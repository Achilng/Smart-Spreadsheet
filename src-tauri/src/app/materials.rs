use super::{
    AppRuntime,
    commands::images::{ImageTransfer, image_bytes_response},
};
use crate::{
    db::{
        TagSummary,
        materials::{Material, MaterialDraft, MaterialPage},
    },
    images::ImageChunks,
    pipeline::{
        self,
        png_rows::{self, Thumbnail},
        read_metadata::{read_novelai_metadata, read_with_hidden},
        stealth_png::StealthRows,
    },
};
use image::{DynamicImage, ImageFormat, ImageReader};
use serde::Serialize;
use std::{
    collections::BTreeMap,
    io::{self, BufRead, Cursor, Seek},
    path::Path,
};
use tauri::{State, ipc::Response};

fn text(error: impl std::fmt::Display) -> String {
    error.to_string()
}

#[derive(Debug, Serialize)]
pub(crate) struct MetadataSection {
    id: String,
    label: String,
    text: String,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct MaterialInspection {
    title: String,
    preview: Vec<u8>,
    #[serde(skip_serializing_if = "Option::is_none")]
    preview_transfer: Option<ImageTransfer>,
    sections: Vec<MetadataSection>,
    warning: Option<String>,
}

fn encode(image: &DynamicImage) -> Result<Vec<u8>, String> {
    use png::DeflateCompression::{FdeflateUltraFast, NoCompression};
    use std::io::Write;

    let (width, height) = (image.width(), image.height());
    let large = width.max(height) > PREVIEW;
    let (color, samples) = match image {
        DynamicImage::ImageRgb16(data) if large => (png::ColorType::Rgb, data.as_raw()),
        DynamicImage::ImageRgba16(data) if large => (png::ColorType::Rgba, data.as_raw()),
        _ => {
            let mut out = Cursor::new(Vec::new());
            image.write_to(&mut out, ImageFormat::Png).map_err(text)?;
            return Ok(out.into_inner());
        }
    };

    let stride = width as usize * color.samples();
    let raw = (stride * 2 + 1) * height as usize;
    let capacity = raw + 64 * 1024;
    let mut bytes = Vec::new();
    bytes.try_reserve_exact(capacity).map_err(text)?;
    bytes.resize(capacity, 0);
    let write = |out: &mut Cursor<&mut [u8]>, compression, filter| {
        let mut encoder = png::Encoder::new(out, width, height);
        encoder.set_color(color);
        encoder.set_depth(png::BitDepth::Sixteen);
        encoder.set_deflate_compression(compression);
        encoder.set_filter(filter);
        let mut writer = encoder.write_header()?;
        let mut stream = writer.stream_writer_with_size(128 * 1024)?;
        let mut row = vec![0; stride * 2];
        for source in samples.chunks_exact(stride) {
            for (dst, sample) in row.as_chunks_mut::<2>().0.iter_mut().zip(source) {
                *dst = sample.to_be_bytes();
            }
            stream.write_all(&row)?;
        }
        stream.finish()?;
        writer.finish()
    };
    let mut output = Cursor::new(&mut bytes[..raw]);
    let result = write(&mut output, FdeflateUltraFast, png::Filter::Adaptive);
    let len = if result.is_err() && output.position() as usize == raw {
        let mut plain = Cursor::new(bytes.as_mut_slice());
        write(&mut plain, NoCompression, png::Filter::NoFilter).map_err(text)?;
        plain.position() as usize
    } else {
        result.map_err(text)?;
        output.position() as usize
    };
    bytes.truncate(len);
    if len < capacity / 2 {
        bytes.shrink_to_fit();
    }
    Ok(bytes)
}

fn limits() -> image::Limits {
    let mut limits = image::Limits::default();
    limits.max_image_width = Some(16384);
    limits.max_image_height = Some(16384);
    limits.max_alloc = Some(512 * 1024 * 1024);
    limits
}

fn render<R: BufRead + Seek, T>(
    reader: ImageReader<R>,
    edge: u32,
    from_rows: impl FnOnce(png::Reader<&mut R>) -> image::ImageResult<T>,
    from_image: impl FnOnce(DynamicImage, bool) -> T,
) -> Result<T, String> {
    let mut reader = reader.with_guessed_format().map_err(text)?;
    let is_png = reader.format() == Some(ImageFormat::Png);
    if is_png {
        let mut input = reader.into_inner();
        // 素材会把小图放大到指定长边，仍须使用原来的插值算法。
        let purpose = png_rows::Purpose::Thumbnail(edge);
        if let Some((rows, _)) = png_rows::open_for(&mut input, limits(), purpose).map_err(text)? {
            if rows.info().width.max(rows.info().height) >= edge {
                return from_rows(rows).map_err(text);
            }
            let image = png_rows::decode_frame(rows).map_err(text)?;
            return Ok(from_image(image, true));
        }
        reader = png_rows::fallback(input).map_err(text)?;
    }
    reader.limits(limits());
    reader
        .decode()
        .map(|image| from_image(image, is_png))
        .map_err(text)
}

fn covers<R: BufRead + Seek>(reader: ImageReader<R>) -> Result<[DynamicImage; 2], String> {
    const LARGE: u32 = 1600;
    const SMALL: u32 = 360;
    render(
        reader,
        LARGE,
        |rows| {
            let mut large = Thumbnail::new(&rows, LARGE);
            let mut small = Thumbnail::new(&rows, SMALL);
            png_rows::visit_rows(rows, |_, row| {
                large.push(row);
                small.push(row);
            })?;
            Ok([large.finish()?, small.finish()?])
        },
        |image, _| [image.thumbnail(LARGE, LARGE), image.thumbnail(SMALL, SMALL)],
    )
}

pub(crate) fn decode(path: &Path) -> Result<[DynamicImage; 2], String> {
    covers(ImageReader::open(path).map_err(text)?)
}

pub(crate) fn decode_bytes(bytes: &[u8]) -> Result<[DynamicImage; 2], String> {
    covers(ImageReader::new(Cursor::new(bytes)))
}

pub(crate) fn cover_pair([large, small]: &[DynamicImage; 2]) -> Result<(Vec<u8>, Vec<u8>), String> {
    Ok((encode(large)?, encode(small)?))
}

fn cover_from_path(path: &str) -> Result<(Vec<u8>, Vec<u8>), String> {
    cover_pair(&decode(Path::new(path))?)
}

enum PreparedCover {
    Memory((Vec<u8>, Vec<u8>)),
    Cached {
        file: std::fs::File,
        cover_len: usize,
        thumb_len: usize,
    },
}

impl PreparedCover {
    fn prepare(pair: (Vec<u8>, Vec<u8>), cache: &Path, remaining: &mut usize) -> Self {
        let size = pair.0.capacity().saturating_add(pair.1.capacity());
        if size > *remaining && let Ok(file) = Self::cache(cache, &pair) {
            return Self::Cached {
                file,
                cover_len: pair.0.len(),
                thumb_len: pair.1.len(),
            };
        }
        *remaining = remaining.saturating_sub(size);
        Self::Memory(pair)
    }

    fn cache(directory: &Path, pair: &(Vec<u8>, Vec<u8>)) -> io::Result<std::fs::File> {
        use std::io::Write;

        let path = crate::fsx::unique_sibling_path(&directory.join("material-cover"), "tmp");
        let mut options = std::fs::OpenOptions::new();
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            use windows_sys::Win32::Storage::FileSystem::FILE_FLAG_DELETE_ON_CLOSE;
            options.share_mode(0).custom_flags(FILE_FLAG_DELETE_ON_CLOSE);
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = options.read(true).write(true).create_new(true).open(&path)?;
        // Unix 在写入前解除路径，读写始终使用同一文件句柄。
        #[cfg(not(windows))]
        drop(crate::fsx::TemporaryFile::new(path));
        file.write_all(&pair.0)?;
        file.write_all(&pair.1)?;
        file.rewind()?;
        Ok(file)
    }

    fn read(self) -> io::Result<(Vec<u8>, Vec<u8>)> {
        use std::io::Read;

        match self {
            Self::Memory(pair) => Ok(pair),
            Self::Cached {
                mut file,
                cover_len,
                thumb_len,
            } => {
                let mut read = |len| -> io::Result<Vec<u8>> {
                    let mut bytes = Vec::new();
                    bytes.try_reserve_exact(len).map_err(io::Error::other)?;
                    bytes.resize(len, 0);
                    file.read_exact(&mut bytes)?;
                    Ok(bytes)
                };
                Ok((read(cover_len)?, read(thumb_len)?))
            }
        }
    }
}

fn metadata_sections(chunks: &BTreeMap<String, String>) -> Vec<MetadataSection> {
    let parsed = pipeline::parse_novelai_metadata(chunks);
    let mut sections = Vec::new();
    let mut add = |id: String, label: String, value: String| {
        if !value.trim().is_empty() {
            sections.push(MetadataSection {
                id,
                label,
                text: value,
            });
        }
    };
    add(
        "positive".into(),
        "正向提示词".into(),
        parsed.positive_prompt,
    );
    add(
        "negative".into(),
        "负向提示词".into(),
        parsed.negative_prompt,
    );
    if let Some(comment) = chunks
        .get("Comment")
        .and_then(|v| serde_json::from_str::<serde_json::Value>(v).ok())
    {
        for (key, label) in [
            ("v4_prompt", "提示词"),
            ("v4_negative_prompt", "负向提示词"),
        ] {
            if let Some(characters) = comment
                .pointer(&format!("/{key}/caption/char_captions"))
                .and_then(|v| v.as_array())
            {
                for (index, character) in characters.iter().enumerate() {
                    if let Some(value) = character.get("char_caption").and_then(|v| v.as_str()) {
                        add(
                            format!("{key}-{index}"),
                            format!("角色 {} {label}", index + 1),
                            value.into(),
                        );
                    }
                }
            }
        }
    }
    if !parsed.character_prompt.trim().is_empty()
        && !sections.iter().any(|s| s.id.starts_with("v4_prompt-"))
    {
        sections.push(MetadataSection {
            id: "characters".into(),
            label: "角色提示词".into(),
            text: parsed.character_prompt,
        });
    }
    for (key, value) in chunks {
        if !value.trim().is_empty() {
            sections.push(MetadataSection {
                id: format!("raw-{key}"),
                label: format!("原始元数据 · {key}"),
                text: value.clone(),
            });
        }
    }
    sections
}

const PREVIEW: u32 = 600;

fn inspect(path: &Path) -> Result<MaterialInspection, String> {
    let (preview, metadata) = render(
        ImageReader::open(path).map_err(text)?,
        PREVIEW,
        |rows| {
            let mut preview = Thumbnail::new(&rows, PREVIEW);
            let mut hidden = (rows.output_color_type().0 == png::ColorType::Rgba)
                .then(|| StealthRows::new(&rows));
            png_rows::visit_rows(rows, |y, row| {
                preview.push(row);
                if let Some(alpha) = &mut hidden {
                    alpha.push(y, row);
                }
            })?;
            let read = read_with_hidden(path, hidden.map_or(Ok(None), StealthRows::finish));
            Ok((preview.finish()?, Some(read)))
        },
        |image, is_png| {
            let preview = image.thumbnail(PREVIEW, PREVIEW);
            let read = is_png.then(|| {
                if image.color().has_alpha() {
                    read_novelai_metadata(path, Some(&image.into_rgba8()))
                } else {
                    read_with_hidden(path, Ok(None))
                }
            });
            (preview, read)
        },
    )?;
    let (sections, warning) = if let Some(read) = metadata {
        let warning = (!read.warnings.is_empty())
            .then(|| format!("{}。仍可手动填写文本。", read.warnings.join("；")));
        (metadata_sections(&read.chunks), warning)
    } else {
        let warning = "此格式可作为展示图；目前元数据提取支持 PNG（含 NovelAI 隐藏元数据）。";
        (Vec::new(), Some(warning.into()))
    };
    Ok(MaterialInspection {
        title: path
            .file_stem()
            .unwrap_or_default()
            .to_string_lossy()
            .into(),
        preview: encode(&preview)?,
        preview_transfer: None,
        sections,
        warning,
    })
}

impl MaterialInspection {
    fn prepare_preview(&mut self, webview: &tauri::Webview, supports_chunks: Option<bool>) {
        const JSON_PREVIEW_LIMIT: usize = 128 * 1024;
        if supports_chunks == Some(true) && self.preview.len() >= JSON_PREVIEW_LIMIT {
            let chunks = ImageChunks::preview(std::mem::take(&mut self.preview));
            self.preview_transfer = Some(ImageTransfer::register(webview, chunks, "素材预览图"));
        }
    }
}

#[tauri::command]
pub(crate) async fn inspect_material_image(
    path: String,
    supports_chunks: Option<bool>,
    webview: tauri::Webview,
) -> Result<MaterialInspection, String> {
    let mut inspection = tauri::async_runtime::spawn_blocking(move || inspect(Path::new(&path)))
        .await
        .map_err(text)??;
    inspection.prepare_preview(&webview, supports_chunks);
    Ok(inspection)
}

#[derive(Serialize)]
pub(crate) struct LibraryMaterialInspection {
    path: String,
    inspection: MaterialInspection,
}

fn inspect_library_image(
    directory: &crate::storage::DataDirectory,
    row_id: i64,
) -> Result<LibraryMaterialInspection, String> {
    let locator = directory
        .open_database()
        .map_err(text)?
        .row_image_locator(row_id)
        .map_err(text)?;
    let path = crate::storage::resolve_image_source(directory, &locator)
        .ok_or_else(|| "这张图片的原文件和库内副本均不可用，请选择其他图片。".to_string())?;
    let mut inspection = inspect(&path)?;
    if let Some(name) = locator
        .image_path
        .as_deref()
        .and_then(|value| Path::new(value).file_stem())
        .filter(|name| !name.is_empty())
    {
        inspection.title = name.to_string_lossy().into_owned();
    }
    Ok(LibraryMaterialInspection {
        path: path.to_string_lossy().into_owned(),
        inspection,
    })
}

#[tauri::command]
pub(crate) async fn inspect_material_library_image(
    runtime: State<'_, AppRuntime>,
    row_id: i64,
    supports_chunks: Option<bool>,
    webview: tauri::Webview,
) -> Result<LibraryMaterialInspection, String> {
    let directory = runtime.active_directory().map_err(text)?;
    let mut result =
        tauri::async_runtime::spawn_blocking(move || inspect_library_image(&directory, row_id))
            .await
            .map_err(text)??;
    result.inspection.prepare_preview(&webview, supports_chunks);
    Ok(result)
}

#[tauri::command]
pub(crate) async fn list_materials(
    runtime: State<'_, AppRuntime>,
    search: String,
    tags: Vec<String>,
    untagged: bool,
    offset: u32,
) -> Result<MaterialPage, String> {
    let directory = runtime.active_directory().map_err(text)?;
    tauri::async_runtime::spawn_blocking(move || {
        directory
            .open_database()
            .map_err(text)?
            .list_materials(&search, &tags, untagged, offset)
            .map_err(text)
    })
    .await
    .map_err(text)?
}

#[tauri::command]
pub(crate) async fn material_tag_counts(
    runtime: State<'_, AppRuntime>,
) -> Result<Vec<TagSummary>, String> {
    let directory = runtime.active_directory().map_err(text)?;
    tauri::async_runtime::spawn_blocking(move || {
        directory
            .open_database()
            .map_err(text)?
            .material_tag_counts()
            .map_err(text)
    })
    .await
    .map_err(text)?
}

#[tauri::command]
pub(crate) async fn material_ids_for_tag(
    runtime: State<'_, AppRuntime>,
    name: String,
) -> Result<Vec<i64>, String> {
    let directory = runtime.active_directory().map_err(text)?;
    tauri::async_runtime::spawn_blocking(move || {
        directory
            .open_database()
            .map_err(text)?
            .material_ids_for_tag(&name)
            .map_err(text)
    })
    .await
    .map_err(text)?
}

#[tauri::command]
pub(crate) async fn restore_material_tag(
    runtime: State<'_, AppRuntime>,
    name: String,
    ids: Vec<i64>,
) -> Result<(), String> {
    let directory = runtime.active_directory().map_err(text)?;
    tauri::async_runtime::spawn_blocking(move || {
        directory
            .open_database()
            .map_err(text)?
            .restore_material_tag(&name, &ids)
            .map_err(text)
    })
    .await
    .map_err(text)?
}

#[tauri::command]
pub(crate) async fn save_material(
    runtime: State<'_, AppRuntime>,
    draft: MaterialDraft,
) -> Result<Material, String> {
    let directory = runtime.active_directory().map_err(text)?;
    tauri::async_runtime::spawn_blocking(move || {
        if draft.id.is_none() && draft.image_path.is_none() {
            return Err("请选择素材展示图".into());
        }
        let images = draft
            .image_path
            .as_deref()
            .map(cover_from_path)
            .transpose()?;
        if draft
            .versions
            .as_ref()
            .is_some_and(|v| v.is_empty() || v.len() > 128)
        {
            return Err("请保留 1 至 128 个版本".into());
        }
        let versions = draft.versions.as_deref().unwrap_or_default();
        let uploads = versions.iter().filter(|v| v.image_path.is_some()).count()
            + usize::from(images.is_some());
        let mut remaining = if uploads <= 1 {
            usize::MAX
        } else {
            use crate::memory::Pressure;
            let mib = match crate::memory::pressure() {
                Pressure::Critical => 3,
                Pressure::Saving => 24,
                Pressure::Normal => 128,
            };
            mib * 1024 * 1024
        };
        let cache = directory.thumbnail_cache_path();
        let mut prepare = |pair| PreparedCover::prepare(pair, &cache, &mut remaining);
        let images = images.map(&mut prepare);
        let mut version_images = Vec::with_capacity(versions.len());
        for version in versions {
            let pair = version.image_path.as_deref().map(cover_from_path).transpose()?;
            version_images.push(pair.map(&mut prepare));
        }
        directory
            .open_database()
            .map_err(text)?
            .save_prepared_material(&draft, images, version_images, PreparedCover::read)
            .map_err(text)
    })
    .await
    .map_err(text)?
}

#[tauri::command]
pub(crate) async fn delete_material(runtime: State<'_, AppRuntime>, id: i64) -> Result<(), String> {
    let directory = runtime.active_directory().map_err(text)?;
    tauri::async_runtime::spawn_blocking(move || {
        directory
            .open_database()
            .map_err(text)?
            .delete_material(id)
            .map_err(text)
    })
    .await
    .map_err(text)?
}

#[tauri::command]
pub(crate) async fn material_image(
    runtime: State<'_, AppRuntime>,
    id: i64,
    thumbnail: bool,
    supports_chunks: Option<bool>,
    webview: tauri::Webview,
) -> Result<Response, String> {
    let directory = runtime.active_directory().map_err(text)?;
    tauri::async_runtime::spawn_blocking(move || {
        directory
            .open_database()
            .map_err(text)?
            .material_image(id, thumbnail)
            .map(|bytes| image_bytes_response(&webview, bytes, supports_chunks, "素材封面"))
            .map_err(text)
    })
    .await
    .map_err(text)?
}

#[tauri::command]
pub(crate) async fn material_version_image(
    runtime: State<'_, AppRuntime>,
    id: i64,
    supports_chunks: Option<bool>,
    webview: tauri::Webview,
) -> Result<Response, String> {
    let directory = runtime.active_directory().map_err(text)?;
    tauri::async_runtime::spawn_blocking(move || {
        directory
            .open_database()
            .map_err(text)?
            .material_version_image(id)
            .map(|bytes| image_bytes_response(&webview, bytes, supports_chunks, "素材版本封面"))
            .map_err(text)
    })
    .await
    .map_err(text)?
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn library_selection_reads_metadata_and_falls_back_to_stored_copy_without_saving() {
        let folder = std::env::temp_dir().join(format!(
            "materials-library-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let directory = crate::storage::DataDirectory::initialize(&folder).unwrap();
        let original = folder.join("original.png");
        let stored = folder.join("files/1/stored.png");
        std::fs::create_dir_all(stored.parent().unwrap()).unwrap();
        let bytes = crate::storage::test_fixtures::metadata_png_bytes(
            "gold dress",
            Some(r#"{"v4_prompt":{"caption":{"char_captions":[{"char_caption":"silver hair"}]}}}"#),
        );
        std::fs::write(&original, &bytes).unwrap();
        std::fs::write(&stored, &bytes).unwrap();
        let original_metadata = std::fs::metadata(&original).unwrap();
        let mut db = directory.open_database().unwrap();
        db.append_batch(
            crate::db::SourceType::Folder,
            "fixture",
            &[crate::db::NewRow {
                source_ordinal: 1,
                identity: "material-library".into(),
                source_size: i64::try_from(original_metadata.len()).ok(),
                source_mtime: crate::pipeline::scan::modified_nanos(&original_metadata),
                image_path: Some(original.to_string_lossy().into_owned()),
                stored_image_rel: Some("stored.png".into()),
                ..crate::db::NewRow::default()
            }],
            |_| Ok(()),
        )
        .unwrap();
        let result = inspect_library_image(&directory, 1).unwrap();
        assert_eq!(Path::new(&result.path), original);
        assert!(
            result
                .inspection
                .sections
                .iter()
                .any(|s| s.id == "v4_prompt-0" && s.text == "silver hair")
        );
        std::fs::rename(&original, folder.join("moved.png")).unwrap();
        let fallback = inspect_library_image(&directory, 1).unwrap();
        assert_eq!(Path::new(&fallback.path), stored);
        assert!(
            fallback
                .inspection
                .sections
                .iter()
                .any(|s| s.id == "positive" && s.text == "gold dress")
        );
        assert!(image::load_from_memory(&fallback.inspection.preview).is_ok());
        assert_eq!(db.list_materials("", &[], false, 0).unwrap().total, 0);
        assert_eq!(std::fs::read(&stored).unwrap(), bytes);
        assert!(inspect_library_image(&directory, 999).is_err());
        std::fs::rename(&stored, folder.join("moved-copy.png")).unwrap();
        assert!(inspect_library_image(&directory, 1).is_err());
        drop(db);
        std::fs::remove_dir_all(folder).unwrap();
    }

    #[test]
    fn metadata_exposes_individual_characters_and_preserves_prompt_text() {
        let chunks = BTreeMap::from([
            ("Description".into(), " best quality, dress ".into()),
            ("Comment".into(), serde_json::json!({"uc":"bad", "v4_prompt":{"caption":{"char_captions":[{"char_caption":"girl, red dress"},{"char_caption":"boy, suit"}]}}, "v4_negative_prompt":{"caption":{"char_captions":[{"char_caption":"hat"}]}}}).to_string()),
        ]);
        let sections = metadata_sections(&chunks);
        assert_eq!(
            sections
                .iter()
                .find(|s| s.id == "v4_prompt-1")
                .unwrap()
                .text,
            "boy, suit"
        );
        assert!(sections.iter().any(|s| s.label == "角色 1 负向提示词"));
        assert!(sections.iter().any(|s| s.id == "raw-Comment"));
        assert!(metadata_sections(&BTreeMap::new()).is_empty());
    }

    #[test]
    fn inspecting_real_png_is_read_only_and_returns_decodable_preview() {
        let folder = std::env::temp_dir().join(format!(
            "materials-inspect-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&folder).unwrap();
        let path = folder.join("source.png");
        let bytes = crate::storage::test_fixtures::metadata_png_bytes(
            "quality, dress",
            Some(
                r#"{"uc":"bad","v4_prompt":{"caption":{"char_captions":[{"char_caption":"girl"}]}}}"#,
            ),
        );
        std::fs::write(&path, &bytes).unwrap();
        let result = inspect(&path).unwrap();
        assert!(
            result
                .sections
                .iter()
                .any(|s| s.id == "positive" && s.text == "quality, dress")
        );
        assert!(
            result
                .sections
                .iter()
                .any(|s| s.id == "v4_prompt-0" && s.text == "girl")
        );
        assert!(image::load_from_memory(&result.preview).is_ok());
        assert_eq!(std::fs::read(&path).unwrap(), bytes);
        assert_eq!(std::fs::read_dir(&folder).unwrap().count(), 1);
        std::fs::write(&path, b"not an image").unwrap();
        assert!(inspect(&path).is_err());
        std::fs::remove_dir_all(folder).unwrap();
    }
}
