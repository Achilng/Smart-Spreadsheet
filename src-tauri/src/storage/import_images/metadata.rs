use super::progress::ProgressReporter;
use super::types::{ImageImportProgress, ImageImportStage};
use crate::db::{NewRow, SourceType};
use crate::memory::DecodePermit;
use crate::pipeline::scan::SourceImage;
use crate::pipeline::{
    artist_string, cancel, metadata_fingerprint, parallel, parse_novelai_metadata, png_rows, png_text,
    read_metadata::{MetadataRead, read_novelai_metadata, read_with_hidden},
    stealth_png::StealthRows,
};
use crate::storage::content_hash::sha256_file;
use crate::storage::perceptual_hash::{batch_phash, phash_of};
use chrono::{DateTime, Local};
use image::{DynamicImage, ImageDecoder, ImageFormat, ImageReader};
use sha2::{Digest, Sha256};
use std::fs;
use std::io::{self, BufReader, Read, Seek, SeekFrom};
use std::path::Path;
use std::time::SystemTime;

pub(super) struct ProcessImageContext<'a> {
    pub(super) source_type: SourceType,
    pub(super) input_display: &'a str,
    pub(super) scan_root_display: &'a str,
    pub(super) staging_root: &'a Path,
}

#[derive(Debug)]
pub(super) struct ParsedImage {
    pub(super) source: SourceImage,
    pub(super) positive_prompt: Option<String>,
    pub(super) character_prompt: Option<String>,
    pub(super) negative_prompt: Option<String>,
    pub(super) artists: Option<String>,
    pub(super) metadata_fingerprint: Option<String>,
    pub(super) perceptual_hash: Option<String>,
    decoded_hash: Option<String>,
    pub(super) vibe_reference_count: u32,
    pub(super) vibe_signature: Option<String>,
    pub(super) vibe_details: String,
    pub(super) image_width: Option<u32>,
    pub(super) image_height: Option<u32>,
    pub(super) generation_model: Option<String>,
    pub(super) generation_sampler: Option<String>,
    pub(super) generation_steps: Option<u32>,
    pub(super) generation_seed: Option<String>,
    pub(super) generation_scale: Option<f64>,
    pub(super) generation_cfg_rescale: Option<f64>,
    pub(super) generation_noise_schedule: Option<String>,
}

pub(super) enum MetadataInspection {
    Valid(Box<ParsedImage>),
    Rejected(SourceImage),
}

struct PngInput {
    file: fs::File,
    sequential_digest: Option<Sha256>,
}

impl Read for PngInput {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        let n = self.file.read(buf)?;
        if let Some(digest) = &mut self.sequential_digest {
            digest.update(&buf[..n]);
        }
        Ok(n)
    }
}

impl Seek for PngInput {
    fn seek(&mut self, pos: SeekFrom) -> io::Result<u64> {
        self.sequential_digest = None;
        self.file.seek(pos)
    }
}

impl PngInput {
    fn finish(mut self) -> Option<String> {
        // 行解码在 IDAT 结束时返回。预读已计入摘要，还需覆盖文件末尾的字节。
        self.sequential_digest.as_ref()?;
        io::copy(&mut self, &mut io::sink()).ok()?;
        self.sequential_digest.map(|hash| format!("{:x}", hash.finalize()))
    }
}

struct DecodedPng {
    pixels: DynamicImage,
    digest: Option<String>,
    _permit: DecodePermit,
}

fn decode_png(path: &Path, dimensions: Option<(u32, u32)>) -> Option<(MetadataRead, DecodedPng)> {
    let mut input = PngInput {
        file: fs::File::open(path).ok()?,
        sequential_digest: Some(Sha256::new()),
    };
    if dimensions.is_some_and(|(width, height)| png_rows::eligible(width, height)) {
        let reader = BufReader::with_capacity(64 * 1024, &mut input);
        if let Some(rows) = png_rows::open(reader).ok()?
            && rows.output_color_type().0 == png::ColorType::Rgba
        {
            let permit = DecodePermit::acquire_import(png_rows::frame_bytes(&rows));
            if cancel::is_requested() {
                return None;
            }
            let (width, height) = rows.info().size();
            let mut alpha = StealthRows::new(width, height);
            let pixels = png_rows::hash_sample(rows, |y, row| alpha.push(y, row)).ok()?;
            let digest = input.finish();
            let read = read_with_hidden(path, alpha.finish());
            return Some((read, DecodedPng { pixels, digest, _permit: permit }));
        }
        input.file.rewind().ok()?;
        input.sequential_digest = Some(Sha256::new());
    }

    let reader = BufReader::with_capacity(64 * 1024, &mut input);
    let mut decoder = ImageReader::with_format(reader, ImageFormat::Png)
        .into_decoder()
        .ok()?;
    let permit = DecodePermit::for_decoder(&mut decoder, true).ok()?;
    if cancel::is_requested() {
        return None;
    }
    let pixels = DynamicImage::from_decoder(decoder).ok()?;
    let digest = input.finish();
    let read = match &pixels {
        DynamicImage::ImageRgba8(rgba) => read_novelai_metadata(path, Some(rgba)),
        other => read_novelai_metadata(path, Some(&other.to_rgba8())),
    };
    Some((read, DecodedPng { pixels, digest, _permit: permit }))
}

pub(super) fn inspect_metadata(image: SourceImage) -> MetadataInspection {
    let path = &image.absolute_path;
    let header = ImageReader::open(path)
        .ok()
        .and_then(|reader| reader.into_decoder().ok())
        .map(|decoder| (decoder.dimensions(), decoder.color_type()));
    let dimensions = header.map(|(size, _)| size);
    let may_have_alpha = header.is_none_or(|(_, color)| color.has_alpha());
    let decoded = if may_have_alpha && !cancel::is_requested() {
        decode_png(path, dimensions)
    } else {
        None
    };
    let (chunks, decoded) = match decoded {
        Some((read, frame)) => (read.chunks, Some(frame)),
        None => (png_text::read_png_text_chunks(path).unwrap_or_default(), None),
    };
    let metadata = parse_novelai_metadata(&chunks);
    let artists = artist_string(&metadata.positive_prompt, Some(&metadata.character_prompt));
    let positive_prompt = nonempty_string(metadata.positive_prompt);
    let character_prompt = nonempty_string(metadata.character_prompt);
    let negative_prompt = nonempty_string(metadata.negative_prompt);
    if positive_prompt.is_none() && character_prompt.is_none() && negative_prompt.is_none() {
        return MetadataInspection::Rejected(image);
    }
    let (perceptual_hash, decoded_hash) = match decoded {
        Some(frame) if frame.digest.is_some() => (Some(phash_of(&frame.pixels)), frame.digest),
        _ => (None, None),
    };
    MetadataInspection::Valid(Box::new(ParsedImage {
        source: image,
        positive_prompt,
        character_prompt,
        negative_prompt,
        artists,
        metadata_fingerprint: metadata_fingerprint(&chunks),
        perceptual_hash,
        decoded_hash,
        vibe_reference_count: metadata.vibe_reference_count,
        vibe_signature: metadata.vibe_signature,
        vibe_details: metadata.vibe_details,
        image_width: dimensions.map(|(width, _)| width),
        image_height: dimensions.map(|(_, height)| height),
        generation_model: metadata.generation_model,
        generation_sampler: metadata.generation_sampler,
        generation_steps: metadata.generation_steps,
        generation_seed: metadata.generation_seed,
        generation_scale: metadata.generation_scale,
        generation_cfg_rescale: metadata.generation_cfg_rescale,
        generation_noise_schedule: metadata.generation_noise_schedule,
    }))
}

pub(super) fn finish_perceptual_hashes<'a>(
    images: impl ExactSizeIterator<Item = &'a mut ParsedImage>,
    reporter: &ProgressReporter<impl Fn(ImageImportProgress) + Sync>,
) -> Option<()> {
    let total = images.len();
    let stage = ImageImportStage::PerceptualHashing;
    reporter.emit(stage, 0, total, true);
    if cancel::is_requested() {
        return None;
    }
    parallel::parallel_map_cancellable(
        images.collect(),
        parallel::worker_count(total),
        cancel::flag(),
        |_, image| {
            let path = &image.source.absolute_path;
            // 元数据读取后源图可能已原位改写，文件编号、大小和时间都可能不变。
            if let Some(expected) = image.decoded_hash.take()
                && sha256_file(path).is_ok_and(|actual| actual == expected)
            {
                return;
            }
            image.perceptual_hash = batch_phash(path, cancel::is_requested);
        },
        |done| reporter.emit(stage, done, total, done == total),
    )
    .map(|_| ())
}

pub(super) fn stage_source(
    source: &SourceImage,
    context: &ProcessImageContext<'_>,
) -> std::io::Result<Option<String>> {
    let staged = context.staging_root.join(&source.relative_path);
    if let Some(parent) = staged.parent()
        && parent != context.staging_root
    {
        fs::create_dir_all(parent)?;
    }
    if context.source_type == SourceType::Archive {
        if fs::rename(&source.absolute_path, &staged).is_err() {
            fs::copy(&source.absolute_path, &staged)?;
        }
        Ok(None)
    } else {
        let file_id = crate::storage::read_file_id(&source.absolute_path);
        fs::copy(&source.absolute_path, &staged)?;
        Ok(file_id)
    }
}

pub(super) fn build_new_row(
    image: ParsedImage,
    identity: String,
    scan_index: usize,
    context: &ProcessImageContext<'_>,
    content_hash: Option<String>,
    source_file_id: Option<String>,
) -> NewRow {
    let relative = &image.source.relative_path;
    let image_path = match context.source_type {
        SourceType::Archive => format!("{} > {relative}", context.input_display),
        _ => format!("{}\\{relative}", context.scan_root_display),
    };
    NewRow {
        source_ordinal: u32::try_from(scan_index + 1).unwrap_or(u32::MAX),
        identity,
        source_size: i64::try_from(image.source.size).ok(),
        source_mtime: image.source.modified_nanos,
        source_file_id,
        content_hash,
        perceptual_hash: image.perceptual_hash,
        metadata_fingerprint: image.metadata_fingerprint,
        time: image.source.created.map(format_local_time),
        positive_prompt: image.positive_prompt,
        character_prompt: image.character_prompt,
        negative_prompt: image.negative_prompt,
        note: None,
        artists: image.artists,
        image_folder: None,
        image_path: Some(image_path),
        stored_image_rel: Some(relative.replace('\\', "/")),
        metadata_failed: false,
        vibe_reference_count: image.vibe_reference_count,
        vibe_signature: image.vibe_signature,
        vibe_details: Some(image.vibe_details),
        image_width: image.image_width,
        image_height: image.image_height,
        generation_model: image.generation_model,
        generation_sampler: image.generation_sampler,
        generation_steps: image.generation_steps,
        generation_seed: image.generation_seed,
        generation_scale: image.generation_scale,
        generation_cfg_rescale: image.generation_cfg_rescale,
        generation_noise_schedule: image.generation_noise_schedule,
    }
}

pub(super) fn nonempty_string(value: String) -> Option<String> {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_owned())
    }
}

pub(super) fn format_local_time(time: SystemTime) -> String {
    let datetime: DateTime<Local> = time.into();
    datetime.format("%Y-%m-%d %H:%M:%S").to_string()
}
