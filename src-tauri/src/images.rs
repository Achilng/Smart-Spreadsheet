use std::collections::hash_map::DefaultHasher;
use std::fs::{self, OpenOptions};
use std::hash::{Hash, Hasher};
use std::io::{self, Cursor, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::time::UNIX_EPOCH;

use image::{DynamicImage, ImageFormat, ImageReader};
use thiserror::Error;

use crate::db::{DatabaseError, RowImageLocator};
use crate::fsx::{TemporaryFile, unique_sibling_path};
use crate::memory::DecodePermit;
use crate::pipeline::png_rows;
use crate::storage::{DataDirectory, ImageSource, StorageError, image_sources};

const THUMBNAIL_MAX_EDGE: u32 = 256;
const GALLERY_PREVIEW_MAX_EDGE: u32 = 1024;
const PREVIEW_MAX_EDGE: u32 = 2048;
const LARGE_PREVIEW_BYTES: u64 = 4 * 1024 * 1024;
const DERIVED_CACHE_MAX_BYTES: u64 = 512 * 1024 * 1024;
const DERIVED_CACHE_TARGET_BYTES: u64 = 448 * 1024 * 1024;
const CACHE_PRUNE_NEW_BYTES: u64 = 64 * 1024 * 1024;
const PNG_SIGNATURE: &[u8] = b"\x89PNG\r\n\x1a\n";
static CACHE_WRITES: AtomicUsize = AtomicUsize::new(0);
static CACHE_NEW_BYTES: AtomicU64 = AtomicU64::new(0);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ImageVariant {
    Overview,
    Compact,
    Thumbnail,
    GalleryPreview,
    Preview,
    Original,
}

impl ImageVariant {
    fn max_edge(self) -> Option<u32> {
        match self {
            Self::Overview => Some(48),
            Self::Compact => Some(96),
            Self::Thumbnail => Some(THUMBNAIL_MAX_EDGE),
            Self::GalleryPreview => Some(GALLERY_PREVIEW_MAX_EDGE),
            Self::Preview => Some(PREVIEW_MAX_EDGE),
            Self::Original => None,
        }
    }

    fn cache_label(self) -> Option<&'static str> {
        match self {
            Self::Overview => Some("overview"),
            Self::Compact => Some("compact"),
            Self::Thumbnail => Some("thumb"),
            Self::GalleryPreview => Some("gallery"),
            Self::Preview => Some("preview"),
            Self::Original => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ImageOrigin {
    ExternalPath,
    /// 受管数据目录中的图片副本。
    StoredCopy,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ImagePayload {
    pub png_bytes: Vec<u8>,
    pub width: u32,
    pub height: u32,
    pub origin: ImageOrigin,
    pub cache_hit: bool,
}

#[derive(Debug, Error)]
pub(crate) enum RowImageError {
    #[error("图片行 ID 必须为正整数: {0}")]
    InvalidRowId(i64),
    #[error("图片数据库查询失败: {0}")]
    Storage(#[from] StorageError),
    #[error("图片行查询失败: {0}")]
    Database(#[from] DatabaseError),
    #[error("图片文件操作失败: {0}")]
    Io(#[from] std::io::Error),
    #[error("图片解码或编码失败: {0}")]
    Image(#[from] image::ImageError),
    #[error("第 {row_id} 行没有可用图片。路径来源: {external}; 副本来源: {stored}")]
    Unavailable {
        row_id: i64,
        external: String,
        stored: String,
    },
}

impl DataDirectory {
    pub(crate) fn load_row_image(
        &self,
        row_id: i64,
        variant: ImageVariant,
    ) -> Result<ImagePayload, RowImageError> {
        if row_id <= 0 {
            return Err(RowImageError::InvalidRowId(row_id));
        }
        let locator = self.open_database()?.row_image_locator(row_id)?;
        load_row_image(self, &locator, variant)
    }
}

pub(crate) fn load_row_image(
    directory: &DataDirectory,
    locator: &RowImageLocator,
    variant: ImageVariant,
) -> Result<ImagePayload, RowImageError> {
    if variant == ImageVariant::Original {
        return with_image_source(directory, locator, |path, origin, _, _, _| load_original(path, origin));
    }
    with_derived_image(directory, locator, variant, |image| match image.load(false)? {
        DerivedOutput::Bytes(payload) => Ok(payload),
        DerivedOutput::File(_) => unreachable!("未启用分块传输"),
    })
}

fn with_image_source<T>(
    directory: &DataDirectory,
    locator: &RowImageLocator,
    read: impl Fn(&Path, ImageOrigin, (&str, &str), &fs::Metadata, Result<&ImageSource<'_>, &str>)
        -> Result<T, RowImageError>,
) -> Result<T, RowImageError> {
    let mut external_error = "未配置路径或原图已变化".to_owned();
    let mut stored_error = "无受管副本".to_owned();
    let mut sources = image_sources(locator, false).into_iter();
    while let Some(source) = sources.next() {
        let load = |path: &Path, origin, key: (&str, &str), other: &str| {
            read(path, origin, key, &fs::metadata(path)?, sources.as_slice().first().ok_or(other))
        };
        let (result, error) = match source {
            ImageSource::External(path) => (
                load(&path, ImageOrigin::ExternalPath, ("external", &path.to_string_lossy()), &stored_error),
                &mut external_error,
            ),
            ImageSource::Stored(relative) => (
                load(&directory.root().join(relative), ImageOrigin::StoredCopy, ("stored", relative), &external_error),
                &mut stored_error,
            ),
        };
        match result {
            Ok(payload) => return Ok(payload),
            Err(reason) => *error = reason.to_string(),
        }
    }
    Err(RowImageError::Unavailable {
        row_id: locator.row_id,
        external: external_error,
        stored: stored_error,
    })
}

pub(crate) enum ImageData {
    Bytes(Vec<u8>),
    Chunks(ImageChunks),
}

impl ImageData {
    pub(crate) fn from_preview(bytes: Vec<u8>) -> Self {
        if should_chunk(bytes.len() as u64) {
            Self::Chunks(ImageChunks::preview(bytes))
        } else {
            Self::Bytes(bytes)
        }
    }
}

fn should_chunk(size: u64) -> bool {
    const CHUNK_THRESHOLD: u64 = 1024 * 1024;
    size >= CHUNK_THRESHOLD && (cfg!(windows) || crate::memory::pressure() != crate::memory::Pressure::Normal)
}

pub(crate) fn preview_data(
    directory: &DataDirectory,
    locator: &RowImageLocator,
    variant: ImageVariant,
) -> Result<ImageData, RowImageError> {
    let constrained = crate::memory::pressure() != crate::memory::Pressure::Normal;
    with_derived_image(directory, locator, variant, |image| {
        let cached = |(file, signature, temporary)| {
            ChunkSource::Cached(Box::new(CachedPreview {
                file,
                signature,
                _unpublished_cache_guard: temporary,
                directory: directory.clone(),
                locator: locator.clone(),
                variant,
            }))
        };
        let source = if constrained && let Some(reader) = image.open_large_cache() {
            cached(reader)
        } else {
            match image.load(constrained)? {
                DerivedOutput::File(reader) => cached(reader),
                DerivedOutput::Bytes(payload) => return Ok(ImageData::from_preview(payload.png_bytes)),
            }
        };
        Ok(ImageData::Chunks(ImageChunks { source, offset: 0 }))
    })
}

pub(crate) enum ImageChunk {
    Bytes(Vec<u8>),
    Restart(u64),
}

enum ChunkSource {
    Original(OriginalFile),
    Preview(Vec<u8>),
    Cached(Box<CachedPreview>),
}

struct CachedPreview {
    file: fs::File,
    signature: FileSignature,
    _unpublished_cache_guard: Option<TemporaryFile>,
    directory: DataDirectory,
    locator: RowImageLocator,
    variant: ImageVariant,
}

pub(crate) struct ImageChunks {
    source: ChunkSource,
    offset: u64,
}

impl ImageChunks {
    pub(crate) fn preview(bytes: Vec<u8>) -> Self {
        Self { source: ChunkSource::Preview(bytes), offset: 0 }
    }

    pub(crate) fn size(&self) -> u64 {
        match &self.source {
            ChunkSource::Original(original) => original.signature.0,
            ChunkSource::Preview(bytes) => bytes.len() as u64,
            ChunkSource::Cached(cache) => cache.signature.0,
        }
    }

    pub(crate) fn finished(&self) -> bool {
        self.offset == self.size()
    }

    pub(crate) fn read_chunk(&mut self, offset: u64, limit: u64) -> Result<ImageChunk, RowImageError> {
        let size = self.size();
        if offset != self.offset || offset >= size {
            return Err(io::Error::from(io::ErrorKind::InvalidInput).into());
        }
        let len = (size - offset).min(limit) as usize;
        let mut bytes = Vec::new();
        bytes.try_reserve_exact(len).map_err(io::Error::other)?;
        let read = |file: &mut fs::File, signature, output: &mut Vec<u8>| -> io::Result<()> {
            output.resize(len, 0);
            file.read_exact(output)?;
            check_unchanged(file, signature)
        };
        match &mut self.source {
            ChunkSource::Preview(preview) => {
                let start = offset as usize;
                bytes.extend_from_slice(&preview[start..start + len]);
            }
            ChunkSource::Cached(cache) => {
                if read(&mut cache.file, cache.signature, &mut bytes).is_err() {
                    drop(bytes);
                    let image = load_row_image(&cache.directory, &cache.locator, cache.variant)?;
                    self.source = ChunkSource::Preview(image.png_bytes);
                    self.offset = 0;
                    return Ok(ImageChunk::Restart(self.size()));
                }
            }
            ChunkSource::Original(original) => {
                if let Err(error) = read(&mut original.file, original.signature, &mut bytes) {
                    self.offset = 0;
                    return original.restart(RowImageError::Io(error).to_string());
                }
            }
        }
        self.offset += len as u64;
        Ok(ImageChunk::Bytes(bytes))
    }
}

type FileSignature = (u64, u128);
type CacheReader = (fs::File, FileSignature, Option<TemporaryFile>);

fn check_unchanged(file: &fs::File, signature: FileSignature) -> io::Result<()> {
    if metadata_signature(&file.metadata()?) != signature {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "原图已变化"));
    }
    Ok(())
}

struct OriginalFile {
    file: fs::File,
    signature: FileSignature,
    row_id: i64,
    origin: ImageOrigin,
    fallback: Result<(PathBuf, FileSignature), String>,
}

impl OriginalFile {
    fn open(path: &Path, signature: FileSignature) -> Result<fs::File, RowImageError> {
        image::image_dimensions(path)?;
        let file = fs::File::open(path)?;
        check_unchanged(&file, signature)?;
        Ok(file)
    }

    fn restart(&mut self, reason: String) -> Result<ImageChunk, RowImageError> {
        let fallback = std::mem::replace(&mut self.fallback, Err(reason.clone()));
        let opened = fallback.and_then(|(path, signature)| {
            Self::open(&path, signature).map(|file| (file, signature)).map_err(|e| e.to_string())
        });
        match opened {
            Ok((file, signature)) => {
                self.file = file;
                self.signature = signature;
                self.origin = match self.origin {
                    ImageOrigin::ExternalPath => ImageOrigin::StoredCopy,
                    ImageOrigin::StoredCopy => ImageOrigin::ExternalPath,
                };
                Ok(ImageChunk::Restart(self.signature.0))
            }
            Err(other) => {
                let (external, stored) = match self.origin {
                    ImageOrigin::ExternalPath => (reason, other),
                    ImageOrigin::StoredCopy => (other, reason),
                };
                Err(RowImageError::Unavailable { row_id: self.row_id, external, stored })
            }
        }
    }
}

pub(crate) fn original_within_limit(
    directory: &DataDirectory,
    locator: &RowImageLocator,
    limit: usize,
) -> Result<Option<Vec<u8>>, RowImageError> {
    with_image_source(directory, locator, |path, _, _, metadata, _| {
        let signature = metadata_signature(metadata);
        let mut file = OriginalFile::open(path, signature)?;
        let len = metadata.len();
        let mut source = (&mut file).take(len);
        let (bytes, read) = if len > limit as u64 {
            let mut reader = io::BufReader::with_capacity(128 * 1024, source);
            (None, io::copy(&mut reader, &mut io::sink())?)
        } else {
            let mut bytes = Vec::new();
            bytes.try_reserve_exact(len as usize).map_err(io::Error::other)?;
            let read = source.read_to_end(&mut bytes)?;
            (Some(bytes), read as u64)
        };
        if read != len {
            return Err(io::Error::from(io::ErrorKind::UnexpectedEof).into());
        }
        check_unchanged(&file, signature)?;
        Ok(bytes)
    })
}

pub(crate) fn original_data(
    directory: &DataDirectory,
    locator: &RowImageLocator,
) -> Result<ImageData, RowImageError> {
    with_image_source(directory, locator, |path, origin, _, metadata, other| {
        if !should_chunk(metadata.len()) {
            return Ok(ImageData::Bytes(load_original(path, origin)?.png_bytes));
        }
        let signature = metadata_signature(metadata);
        let file = OriginalFile::open(path, signature)?;
        let fallback = other.map_err(str::to_owned).and_then(|source| {
            let path = match source {
                ImageSource::External(path) => path.clone(),
                ImageSource::Stored(relative) => directory.root().join(relative),
            };
            let path = std::path::absolute(path).map_err(|e| RowImageError::Io(e).to_string())?;
            let metadata = fs::metadata(&path).map_err(|e| RowImageError::Io(e).to_string())?;
            Ok((path, metadata_signature(&metadata)))
        });
        let original = OriginalFile { file, signature, row_id: locator.row_id, origin, fallback };
        Ok(ImageData::Chunks(ImageChunks { source: ChunkSource::Original(original), offset: 0 }))
    })
}

fn load_original(path: &Path, origin: ImageOrigin) -> Result<ImagePayload, RowImageError> {
    let dimensions = image::image_dimensions(path)?;
    Ok(ImagePayload {
        png_bytes: fs::read(path)?,
        width: dimensions.0,
        height: dimensions.1,
        origin,
        cache_hit: false,
    })
}

struct DerivedImage<'a> {
    directory: &'a DataDirectory,
    row_id: i64,
    path: &'a Path,
    source: (&'a str, &'a str),
    signature: FileSignature,
    origin: ImageOrigin,
    max_edge: u32,
    cache_path: PathBuf,
    cached: Option<fs::Metadata>,
}

enum DerivedOutput<F> {
    Bytes(ImagePayload),
    File(F),
}

type PendingImage = DerivedOutput<(PendingCache, u64)>;

fn with_derived_image<T>(
    directory: &DataDirectory,
    locator: &RowImageLocator,
    variant: ImageVariant,
    read: impl Fn(DerivedImage<'_>) -> Result<T, RowImageError>,
) -> Result<T, RowImageError> {
    let label = variant.cache_label().expect("derived image variant");
    let max_edge = variant.max_edge().expect("derived image size");
    let row_id = locator.row_id;
    with_image_source(directory, locator, |path, origin, source, metadata, _| {
        let signature = metadata_signature(metadata);
        let cache_path = image_cache_path(directory, row_id, label,
            &(source.0, source.1, signature, Some(max_edge)));
        let cached = cache_path.metadata().ok().filter(fs::Metadata::is_file);
        read(DerivedImage { directory, row_id, path, source, signature, origin, max_edge, cache_path, cached })
    })
}

impl DerivedImage<'_> {
    fn open_large_cache(&self) -> Option<CacheReader> {
        use std::io::Seek;
        let meta = self.cached.as_ref().filter(|meta| meta.len() > LARGE_PREVIEW_BYTES)?;
        let signature = metadata_signature(meta);
        let mut file = fs::File::open(&self.cache_path).ok()?;
        let reader = io::BufReader::new(&mut file);
        ImageReader::with_format(reader, ImageFormat::Png).into_dimensions().ok()?;
        file.rewind().ok()?;
        check_unchanged(&file, signature).ok()?;
        Some((file, signature, None))
    }

    fn load(self, stream_large: bool) -> Result<DerivedOutput<CacheReader>, RowImageError> {
        let Self { directory, row_id, path, source, signature, origin, max_edge, cache_path, cached } = self;
        if cached.is_some() && let Some(payload) = read_cached_image(&cache_path, origin)? {
            return Ok(DerivedOutput::Bytes(payload));
        }
        let spill = stream_large.then_some(cache_path.as_path());
        let decode_source = || decode_resized(path, Some(signature.0), max_edge, origin, spill);
        let (output, permit) = if max_edge < THUMBNAIL_MAX_EDGE {
            let thumb = image_cache_path(directory, row_id, "thumb",
                &(source.0, source.1, signature, Some(THUMBNAIL_MAX_EDGE)));
            decode_resized(&thumb, None, max_edge, origin, None).or_else(|_| decode_source())?
        } else {
            decode_source()?
        };
        write_cache_atomically(directory, &cache_path, output, stream_large, permit, origin)
    }
}

fn decode_resized(
    path: &Path,
    source_bytes: Option<u64>,
    max_edge: u32,
    origin: ImageOrigin,
    spill: Option<&Path>,
) -> Result<(PendingImage, Option<DecodePermit>), RowImageError> {
    let mut source = std::io::BufReader::new(fs::File::open(path)?);
    let reader = ImageReader::new(&mut source).with_guessed_format()?;
    let format = reader.format().ok_or(std::io::ErrorKind::InvalidData).map_err(std::io::Error::from)?;
    let reader = if format == ImageFormat::Png {
        let purpose = if max_edge <= THUMBNAIL_MAX_EDGE {
            png_rows::Purpose::Thumbnail(max_edge)
        } else if crate::memory::pressure() == crate::memory::Pressure::Normal {
            png_rows::Purpose::EightBit
        } else {
            png_rows::Purpose::Preview(max_edge)
        };
        if let Some((rows, stream)) =
            png_rows::open_for(&mut source, image::Limits::default(), purpose)?
        {
            if stream {
                let original = rows.info().size();
                let size = png_rows::preview_size(original, max_edge);
                let (width, height) = size;
                let stride = rows.output_line_size(width)
                    .ok_or_else(|| io::Error::from(io::ErrorKind::InvalidData))?;
                let raw = stride * height as usize;
                // 最长边 2048。另留 64 KiB 容纳滤波字节、无压缩块与 PNG 块头。
                let capacity = raw + 64 * 1024;
                let mut budget = capacity as u64 + 2 * 1024 * 1024;
                if original != size {
                    let channels = rows.output_color_type().0.samples() as u64;
                    const DECODE_AND_RESIZE_ROWS: u64 = 8;
                    let row_bytes = u64::from(original.0) * channels * 2;
                    budget += DECODE_AND_RESIZE_ROWS * row_bytes;
                }
                let permit = DecodePermit::acquire_preview(budget);
                let color = rows.output_color_type();
                let allow_first_block_fallback =
                    source_bytes.is_none_or(|bytes| bytes >= (raw / 2) as u64);
                let output = || PreviewSink::Memory { bytes: Vec::new(), capacity, spill };
                let encoded = png_rows::write_preview(
                    rows,
                    size,
                    capacity,
                    allow_first_block_fallback,
                    None,
                    output,
                )?;
                let (sink, written) = match encoded {
                    png_rows::Preview::Encoded(sink, len) => (sink, len),
                    png_rows::Preview::Retry(compression) => {
                        use std::io::Seek;
                        source.rewind()?;
                        let (rows, _) = png_rows::open_for(source, image::Limits::default(), purpose)?
                            .filter(|(r, valid)| {
                                *valid && r.info().size() == original && r.output_color_type() == color
                            })
                            .ok_or_else(|| io::Error::from(io::ErrorKind::InvalidData))?;
                        let retry = png_rows::write_preview(rows, size, capacity, false, Some(compression), output)?;
                        match retry {
                            png_rows::Preview::Encoded(sink, len) => (sink, len),
                            png_rows::Preview::Retry(_) => return Err(io::Error::other("预览编码失败").into()),
                        }
                    }
                };
                let output = match sink {
                    PreviewSink::Memory { mut bytes, .. } => {
                        if bytes.len() != written {
                            return Err(io::Error::other("PNG 预览数据写入不完整").into());
                        }
                        if bytes.len() < bytes.capacity() / 2 {
                            bytes.shrink_to_fit();
                        }
                        DerivedOutput::Bytes(ImagePayload {
                            png_bytes: bytes, width, height, origin, cache_hit: false,
                        })
                    }
                    PreviewSink::Disk(writer, pending) => {
                        drop(writer);
                        DerivedOutput::File((pending, written as u64))
                    }
                };
                return Ok((output, Some(permit)));
            }
            let resize = rows.info().width.max(rows.info().height) > max_edge;
            let bytes = if resize {
                png_rows::thumbnail_bytes(&rows, max_edge)
            } else {
                png_rows::frame_bytes(&rows)
            };
            let _permit = DecodePermit::acquire_preview(bytes);
            let image = if resize {
                png_rows::thumbnail(rows, max_edge)?
            } else {
                png_rows::decode_frame(rows)?
            };
            return Ok((DerivedOutput::Bytes(encode_resized(image, max_edge, origin, false)?), None));
        }
        png_rows::fallback(source)?
    } else {
        ImageReader::with_format(source, format)
    };
    let mut decoder = reader.into_decoder()?;
    let _permit = DecodePermit::for_preview(&mut decoder)?;
    let image = DynamicImage::from_decoder(decoder)?;
    Ok((DerivedOutput::Bytes(encode_resized(image, max_edge, origin, false)?), None))
}

fn encode_resized(
    image: DynamicImage,
    max_edge: u32,
    origin: ImageOrigin,
    cache_hit: bool,
) -> Result<ImagePayload, RowImageError> {
    let resized = if image.width() <= max_edge && image.height() <= max_edge {
        image
    } else {
        image.thumbnail(max_edge, max_edge)
    };
    let width = resized.width();
    let height = resized.height();
    let mut output = Cursor::new(Vec::new());
    resized.write_to(&mut output, ImageFormat::Png)?;
    Ok(ImagePayload {
        png_bytes: output.into_inner(),
        width,
        height,
        origin,
        cache_hit,
    })
}

fn read_cached_image(
    path: &Path,
    origin: ImageOrigin,
) -> Result<Option<ImagePayload>, RowImageError> {
    let bytes = fs::read(path)?;
    if !bytes.starts_with(PNG_SIGNATURE) {
        let _ = fs::remove_file(path);
        return Ok(None);
    }
    let dimensions = ImageReader::new(Cursor::new(bytes.as_slice()))
        .with_guessed_format()?
        .into_dimensions()?;
    Ok(Some(ImagePayload {
        png_bytes: bytes,
        width: dimensions.0,
        height: dimensions.1,
        origin,
        cache_hit: true,
    }))
}

fn image_cache_path<T: Hash>(
    directory: &DataDirectory,
    row_id: i64,
    cache_label: &str,
    signature: &T,
) -> PathBuf {
    let mut hasher = DefaultHasher::new();
    signature.hash(&mut hasher);
    directory.thumbnail_cache_path().join(format!(
        "row-{row_id}-{cache_label}-{:016x}.png",
        hasher.finish()
    ))
}

fn metadata_signature(metadata: &fs::Metadata) -> (u64, u128) {
    let modified = metadata
        .modified()
        .ok()
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .map_or(0, |duration| duration.as_nanos());
    (metadata.len(), modified)
}

struct PendingCache {
    path: PathBuf,
    guard: TemporaryFile,
}

impl PendingCache {
    fn create(path: &Path, bytes: &[u8]) -> io::Result<(fs::File, Self)> {
        let path = unique_sibling_path(path, "thumbnail");
        let file = OpenOptions::new().write(true).create_new(true).open(&path)?;
        let guard = TemporaryFile::new(path.clone());
        let mut writer = file;
        writer.write_all(bytes)?;
        Ok((writer, Self { path, guard }))
    }
}

enum PreviewSink<'a> {
    Memory { bytes: Vec<u8>, capacity: usize, spill: Option<&'a Path> },
    Disk(io::BufWriter<fs::File>, PendingCache),
}

impl Write for PreviewSink<'_> {
    fn write(&mut self, data: &[u8]) -> io::Result<usize> {
        if let Self::Memory { bytes, spill, .. } = self
            && bytes.len() + data.len() > LARGE_PREVIEW_BYTES as usize
            && let Some(path) = spill.take()
            && let Ok((file, pending)) = PendingCache::create(path, bytes)
        {
            *self = Self::Disk(io::BufWriter::with_capacity(256 * 1024, file), pending);
        }
        match self {
            Self::Disk(writer, _) => writer.write(data),
            Self::Memory { bytes, capacity, spill } => {
                let total = bytes.len() + data.len();
                if total > bytes.capacity() {
                    let target = match total {
                        ..=4096 => 4096,
                        4097..=524_288 => 512 * 1024,
                        _ if spill.is_some() => LARGE_PREVIEW_BYTES as usize,
                        _ => *capacity,
                    };
                    bytes.try_reserve_exact(target.min(*capacity) - bytes.len()).map_err(io::Error::other)?;
                }
                bytes.extend_from_slice(data);
                Ok(data.len())
            }
        }
    }

    fn flush(&mut self) -> io::Result<()> {
        match self {
            Self::Memory { .. } => Ok(()),
            Self::Disk(writer, _) => writer.flush(),
        }
    }
}

fn write_cache_atomically(
    directory: &DataDirectory,
    path: &Path,
    output: PendingImage,
    stream_large: bool,
    permit: Option<DecodePermit>,
    origin: ImageOrigin,
) -> Result<DerivedOutput<CacheReader>, RowImageError> {
    let written_bytes = match &output {
        DerivedOutput::Bytes(payload) => payload.png_bytes.len() as u64,
        DerivedOutput::File((_, written)) => *written,
    };
    let stream_large = stream_large && written_bytes > LARGE_PREVIEW_BYTES;
    let permit = permit.filter(|_| stream_large);
    let (pending, mut payload) = match output {
        DerivedOutput::Bytes(payload) => {
            if path.is_file() {
                return Ok(DerivedOutput::Bytes(payload));
            }
            let (file, pending) = PendingCache::create(path, &payload.png_bytes)?;
            drop(file);
            (pending, Some(payload))
        }
        DerivedOutput::File((pending, _)) => (pending, None),
    };
    let PendingCache { path: temporary, mut guard } = pending;
    let spilled = payload.is_none();
    let mut buffered = || -> Result<_, RowImageError> {
        if let Some(payload) = payload.take() {
            return Ok(DerivedOutput::Bytes(payload));
        }
        let mut image = read_cached_image(&temporary, origin)?
            .filter(|image| image.png_bytes.len() as u64 == written_bytes)
            .ok_or_else(|| io::Error::other("PNG 预览数据写入不完整"))?;
        image.cache_hit = false;
        Ok(DerivedOutput::Bytes(image))
    };
    let mut result = if stream_large
        && let Ok(file) = fs::File::open(&temporary)
        && let Ok(meta) = file.metadata()
    {
        if meta.len() != written_bytes {
            return Err(io::Error::other("PNG 预览数据写入不完整").into());
        }
        DerivedOutput::File((file, metadata_signature(&meta), None))
    } else {
        buffered()?
    };
    let published = loop {
        if spilled && path.is_file() {
            break false;
        }
        match fs::rename(&temporary, path) {
            Ok(()) => break true,
            Err(_) if path.is_file() => break false,
            Err(_) if matches!(result, DerivedOutput::File(_)) => {
                drop(result);
                result = buffered()?;
            }
            Err(error) => return Err(error.into()),
        }
    };
    drop(payload);
    drop(permit);
    if published {
        guard.commit();
        prune_derived_cache_if_needed(directory, path, written_bytes);
    } else if let DerivedOutput::File((_, _, temporary)) = &mut result {
        *temporary = Some(guard);
    }
    Ok(result)
}

fn prune_derived_cache_if_needed(
    directory: &DataDirectory,
    protected_path: &Path,
    written_bytes: u64,
) {
    let previous_writes = CACHE_WRITES.fetch_add(1, Ordering::Relaxed);
    let previous_bytes = CACHE_NEW_BYTES.fetch_add(written_bytes, Ordering::Relaxed);
    if !cache_prune_due(previous_writes, previous_bytes, written_bytes) {
        return;
    }

    let cache = directory.thumbnail_cache_path();
    let Ok(entries) = fs::read_dir(&cache) else {
        return;
    };
    let mut total_bytes = 0_u64;
    let mut cached_files = Vec::new();
    for entry in entries.filter_map(Result::ok) {
        let name = entry.file_name();
        let text = name.to_string_lossy();
        if !text.starts_with("row-") || !text.ends_with(".png") {
            continue;
        }
        let Ok(metadata) = entry.metadata() else {
            continue;
        };
        // Windows 的目录枚举已经带回文件信息，只有符号链接需要额外查询目标。
        if !metadata.is_file() && !(metadata.is_symlink() && entry.path().is_file()) {
            continue;
        }
        total_bytes = total_bytes.saturating_add(metadata.len());
        cached_files.push((
            metadata.modified().unwrap_or(UNIX_EPOCH),
            metadata.len(),
            name,
        ));
    }
    if total_bytes <= DERIVED_CACHE_MAX_BYTES {
        return;
    }

    cached_files.sort_unstable_by_key(|(modified, _, _)| *modified);
    for (_, bytes, name) in cached_files {
        let path = cache.join(name);
        if path == protected_path {
            continue;
        }
        if fs::remove_file(path).is_ok() {
            total_bytes = total_bytes.saturating_sub(bytes);
        }
        if total_bytes <= DERIVED_CACHE_TARGET_BYTES {
            break;
        }
    }
}

fn cache_prune_due(previous_writes: usize, previous_bytes: u64, written_bytes: u64) -> bool {
    previous_writes == 0
        || written_bytes
            >= CACHE_PRUNE_NEW_BYTES.saturating_sub(previous_bytes % CACHE_PRUNE_NEW_BYTES)
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::time::{SystemTime, UNIX_EPOCH};

    use super::*;

    #[test]
    fn cache_pruning_runs_once_then_only_after_each_new_byte_budget() {
        assert!(cache_prune_due(0, 0, 1));
        assert!(!cache_prune_due(1, 0, 1));
        assert!(!cache_prune_due(1, CACHE_PRUNE_NEW_BYTES - 2, 1));
        assert!(cache_prune_due(2, CACHE_PRUNE_NEW_BYTES - 1, 1));
        assert!(cache_prune_due(3, 0, CACHE_PRUNE_NEW_BYTES));

        let average_cache_file_bytes = 32 * 1024;
        let mut cumulative_bytes = 0_u64;
        let mut full_directory_scans = 0;
        for previous_writes in 0..50_000 {
            if cache_prune_due(previous_writes, cumulative_bytes, average_cache_file_bytes) {
                full_directory_scans += 1;
            }
            cumulative_bytes += average_cache_file_bytes;
        }
        assert_eq!(full_directory_scans, 25);
    }

    #[test]
    fn falls_back_to_stored_copy_and_reuses_thumbnail_cache() {
        let temporary = TemporaryImageDirectory::new();
        let directory = DataDirectory::initialize(&temporary.data).unwrap();
        let stored_dir = directory.files_path().join("1").join("embedded");
        fs::create_dir_all(&stored_dir).unwrap();
        image::DynamicImage::new_rgb8(800, 600)
            .save_with_format(stored_dir.join("row-1.png"), ImageFormat::Png)
            .unwrap();
        let locator = RowImageLocator {
            row_id: 1,
            image_path: Some(
                temporary
                    .root
                    .join("missing.png")
                    .to_string_lossy()
                    .into_owned(),
            ),
            stored_image_path: Some("files/1/embedded/row-1.png".into()),
            stored_image_is_original: false,
            source_size: None,
            source_mtime: None,
            original_missing: false,
        };

        let first = load_row_image(&directory, &locator, ImageVariant::Thumbnail).unwrap();
        let second = load_row_image(&directory, &locator, ImageVariant::Thumbnail).unwrap();

        assert_eq!(first.origin, ImageOrigin::StoredCopy);
        assert!(!first.cache_hit);
        assert!(first.width <= THUMBNAIL_MAX_EDGE);
        assert!(first.height <= THUMBNAIL_MAX_EDGE);
        assert!(first.png_bytes.starts_with(PNG_SIGNATURE));
        assert_eq!(second.png_bytes, first.png_bytes);
        assert!(second.cache_hit);
        assert_eq!(
            fs::read_dir(directory.thumbnail_cache_path())
                .unwrap()
                .count(),
            1
        );
    }

    #[test]
    fn prefers_external_image_over_stored_copy() {
        let temporary = TemporaryImageDirectory::new();
        let directory = DataDirectory::initialize(&temporary.data).unwrap();
        let external = temporary.root.join("external.png");
        image::DynamicImage::new_rgb8(640, 320)
            .save_with_format(&external, ImageFormat::Png)
            .unwrap();
        let locator = RowImageLocator {
            row_id: 7,
            image_path: Some(external.to_string_lossy().into_owned()),
            stored_image_path: Some("files/1/missing.png".into()),
            stored_image_is_original: true,
            source_size: None,
            source_mtime: None,
            original_missing: false,
        };

        let payload = load_row_image(&directory, &locator, ImageVariant::Preview).unwrap();

        assert_eq!(payload.origin, ImageOrigin::ExternalPath);
        assert_eq!((payload.width, payload.height), (640, 320));
        assert!(!payload.cache_hit);
    }

    #[test]
    fn caches_each_resized_tier_and_returns_original_bytes_unchanged() {
        let temporary = TemporaryImageDirectory::new();
        let directory = DataDirectory::initialize(&temporary.data).unwrap();
        let external = temporary.root.join("large.png");
        image::DynamicImage::new_rgb8(2_400, 1_200)
            .save_with_format(&external, ImageFormat::Png)
            .unwrap();
        let locator = RowImageLocator {
            row_id: 9,
            image_path: Some(external.to_string_lossy().into_owned()),
            stored_image_path: None,
            stored_image_is_original: true,
            source_size: None,
            source_mtime: None,
            original_missing: false,
        };

        let thumbnail = load_row_image(&directory, &locator, ImageVariant::Thumbnail).unwrap();
        let gallery = load_row_image(&directory, &locator, ImageVariant::GalleryPreview).unwrap();
        let preview = load_row_image(&directory, &locator, ImageVariant::Preview).unwrap();
        let original = load_row_image(&directory, &locator, ImageVariant::Original).unwrap();

        assert_eq!((thumbnail.width, thumbnail.height), (256, 128));
        assert_eq!((gallery.width, gallery.height), (1_024, 512));
        assert_eq!((preview.width, preview.height), (2_048, 1_024));
        assert_eq!((original.width, original.height), (2_400, 1_200));
        assert_eq!(original.png_bytes, fs::read(&external).unwrap());
        assert_eq!(
            fs::read_dir(directory.thumbnail_cache_path())
                .unwrap()
                .count(),
            3
        );

        assert!(
            load_row_image(&directory, &locator, ImageVariant::GalleryPreview)
                .unwrap()
                .cache_hit
        );
        assert!(
            load_row_image(&directory, &locator, ImageVariant::Preview)
                .unwrap()
                .cache_hit
        );
    }

    struct TemporaryImageDirectory {
        root: PathBuf,
        data: PathBuf,
    }

    impl TemporaryImageDirectory {
        fn new() -> Self {
            let parent = Path::new(r"D:\Agent\Agent_temp");
            let parent = if parent.is_dir() {
                parent.to_owned()
            } else {
                std::env::temp_dir()
            };
            let nonce = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .expect("system clock should be valid")
                .as_nanos();
            let root = parent.join(format!(
                "smart-spreadsheet-images-{}-{nonce}",
                std::process::id()
            ));
            Self {
                data: root.join("data"),
                root,
            }
        }
    }

    impl Drop for TemporaryImageDirectory {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.root);
        }
    }
}
