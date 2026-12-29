use super::progress::ProgressReporter;
use super::types::{ImageImportProgress, ImageImportStage};
use crate::db::{NewRow, SourceType};
use crate::memory::DecodePermit;
use crate::pipeline::scan::SourceImage;
use crate::pipeline::{
    artist_string, cancel, metadata_fingerprint, parallel, parse_novelai_metadata, png_text,
    read_metadata::read_novelai_metadata,
};
use crate::storage::content_hash::sha256_file;
use crate::storage::perceptual_hash::{compute_phash, phash_of};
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
    decode_bytes: u64,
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

fn decode_png(path: &Path) -> Option<(DynamicImage, Option<String>)> {
    let mut input = PngInput {
        file: fs::File::open(path).ok()?,
        sequential_digest: Some(Sha256::new()),
    };
    let reader = BufReader::with_capacity(64 * 1024, &mut input);
    let pixels = ImageReader::with_format(reader, ImageFormat::Png)
        .decode()
        .ok()?;
    // 解码器可能在像素数据结束时提前返回。缓冲区预读的字节已计入摘要。
    let digest = if input.sequential_digest.is_some() && io::copy(&mut input, &mut io::sink()).is_ok() {
        input.sequential_digest.map(|hash| format!("{:x}", hash.finalize()))
    } else {
        None
    };
    Some((pixels, digest))
}

pub(super) fn inspect_metadata(image: SourceImage) -> MetadataInspection {
    let path = &image.absolute_path;
    let header = ImageReader::open(path)
        .ok()
        .and_then(|reader| reader.into_decoder().ok())
        .map(|decoder| (decoder.dimensions(), decoder.color_type()));
    let dimensions = header.map(|(size, _)| size);
    let may_have_alpha = header.is_none_or(|(_, color)| color.has_alpha());
    let decode_bytes = header.map_or(0, |((width, height), color)| {
        let conversion = if may_have_alpha && color != image::ColorType::Rgba8 { 4 } else { 0 };
        (u64::from(width) * u64::from(height))
            .saturating_mul(u64::from(color.bytes_per_pixel()) + conversion)
    });
    let _permit = may_have_alpha.then(|| DecodePermit::acquire_import(decode_bytes));
    let decoded = if may_have_alpha && !cancel::is_requested() {
        decode_png(path)
    } else {
        None
    };
    let chunks = match decoded.as_ref().map(|(pixels, _)| pixels) {
        Some(DynamicImage::ImageRgba8(rgba)) => read_novelai_metadata(path, Some(rgba)).chunks,
        Some(other) => read_novelai_metadata(path, Some(&other.to_rgba8())).chunks,
        None => png_text::read_png_text_chunks(path).unwrap_or_default(),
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
        Some((pixels, Some(hash))) => (Some(phash_of(&pixels)), Some(hash)),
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
        decode_bytes,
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
            let _permit = DecodePermit::acquire_import(image.decode_bytes);
            if !cancel::is_requested() {
                image.perceptual_hash = compute_phash(path).ok();
            }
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
