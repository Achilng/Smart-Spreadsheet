//! NovelAI Alpha 通道隐写元数据读取与清洗。
//!
//! NovelAI 会按列扫描 RGBA 图片的 Alpha 通道，并把 `stealth_pngcomp`、
//! 32 位大端数据位数和 gzip JSON 依次写入每个像素 Alpha 值的最低位。

use std::collections::BTreeMap;
use std::io::{BufRead, Read, Seek};
use std::path::Path;

use flate2::read::GzDecoder;
use image::{DynamicImage, ImageDecoder, ImageFormat, ImageReader, RgbaImage};
use serde_json::Value;
use thiserror::Error;

use super::png_rows;
use crate::memory::DecodePermit;

const MAGIC: &[u8] = b"stealth_pngcomp";
const HEADER_BYTES: usize = MAGIC.len() + 4;
const HEADER_BITS: usize = HEADER_BYTES * 8;
const _: () = assert!(HEADER_BITS <= png_rows::MIN_HEIGHT as usize);
const MAX_METADATA_BYTES: usize = 64 * 1024 * 1024;

#[derive(Debug, Error)]
pub enum StealthPngError {
    #[error("图片解码失败: {0}")]
    Image(#[from] image::ImageError),
    #[error("NovelAI 隐写元数据长度无效")]
    InvalidLength,
    #[error("NovelAI 隐写元数据不完整")]
    Truncated,
    #[error("NovelAI 隐写元数据解压失败: {0}")]
    Gzip(#[from] std::io::Error),
    #[error("NovelAI 隐写元数据 JSON 无效: {0}")]
    Json(#[from] serde_json::Error),
    #[error("NovelAI 隐写元数据必须是 JSON 对象")]
    NotAnObject,
}

/// 读取 NovelAI 写在 Alpha 最低位中的 gzip JSON。
/// 不存在 `stealth_pngcomp` 签名时返回 `None`。
pub fn read_stealth_png_metadata(
    path: impl AsRef<Path>,
) -> Result<Option<BTreeMap<String, String>>, StealthPngError> {
    let mut source = ImageReader::open(path).map_err(image::ImageError::from)?;
    if source.format() == Some(ImageFormat::Png) {
        let mut input = source.into_inner();
        if let Some(rows) = png_rows::open_for_analysis(&mut input)? {
            let _permit = DecodePermit::acquire_import(png_rows::frame_bytes(&rows));
            if rows.output_color_type().0 == png::ColorType::Rgb {
                png_rows::visit_rows(rows, |_, _| {})?;
                return Ok(None);
            }
            let mut hidden = StealthRows::new(&rows);
            png_rows::visit_rows(rows, |y, row| hidden.push(y, row))?;
            return hidden.finish();
        }
        source = png_rows::fallback(input).map_err(image::ImageError::from)?;
    }
    let mut decoder = source.into_decoder()?;
    let has_alpha = decoder.color_type().has_alpha();
    let _permit = DecodePermit::for_decoder(&mut decoder, has_alpha)?;
    let image = DynamicImage::from_decoder(decoder)?;
    if !has_alpha {
        return Ok(None);
    }
    read_stealth_png_metadata_from_rgba(&image.into_rgba8())
}

pub fn read_stealth_png_metadata_from_rgba(
    image: &RgbaImage,
) -> Result<Option<BTreeMap<String, String>>, StealthPngError> {
    read_stealth_limited(image, MAX_METADATA_BYTES, |_, _| true)
}

pub(super) fn read_stealth_limited(
    image: &RgbaImage,
    limit: usize,
    keep: impl Fn(&str, &Value) -> bool,
) -> Result<Option<BTreeMap<String, String>>, StealthPngError> {
    let capacity_bytes = usize::try_from(u64::from(image.width()) * u64::from(image.height()) / 8)
        .map_err(|_| StealthPngError::InvalidLength)?;
    if capacity_bytes < HEADER_BYTES {
        return Ok(None);
    }

    let header = extract_bytes(image, 0, HEADER_BYTES)?;
    let Some(compressed_length) = payload_length(&header, capacity_bytes, limit)? else {
        return Ok(None);
    };
    let compressed = extract_bytes(image, HEADER_BYTES, compressed_length)?;
    decode_payload(&compressed, limit, keep)
}

fn payload_length(
    header: &[u8],
    capacity_bytes: usize,
    limit: usize,
) -> Result<Option<usize>, StealthPngError> {
    if &header[..MAGIC.len()] != MAGIC {
        return Ok(None);
    }
    let bit_length = u32::from_be_bytes(
        header[MAGIC.len()..HEADER_BYTES]
            .try_into()
            .expect("four-byte length"),
    );
    if bit_length % 8 != 0 {
        return Err(StealthPngError::InvalidLength);
    }
    let compressed_length =
        usize::try_from(bit_length / 8).map_err(|_| StealthPngError::InvalidLength)?;
    if compressed_length > limit
        || HEADER_BYTES
            .checked_add(compressed_length)
            .is_none_or(|required| required > capacity_bytes)
    {
        return Err(StealthPngError::Truncated);
    }
    Ok(Some(compressed_length))
}

fn decode_payload(
    compressed: &[u8],
    limit: usize,
    keep: impl Fn(&str, &Value) -> bool,
) -> Result<Option<BTreeMap<String, String>>, StealthPngError> {
    let mut decoder = GzDecoder::new(compressed);
    let mut json_bytes = Vec::new();
    decoder
        .by_ref()
        .take((limit + 1) as u64)
        .read_to_end(&mut json_bytes)?;
    if json_bytes.len() > limit {
        return Err(StealthPngError::InvalidLength);
    }
    let Value::Object(object) = serde_json::from_slice(&json_bytes)? else {
        return Err(StealthPngError::NotAnObject);
    };
    drop(json_bytes);
    let mut metadata = BTreeMap::new();
    for (key, value) in object {
        if !keep(&key, &value) {
            continue;
        }
        let mut text = match value {
            Value::String(text) => text,
            value => serde_json::to_string(&value)?,
        };
        text.shrink_to_fit();
        metadata.insert(key, text);
    }
    Ok(Some(metadata))
}

pub(crate) struct StealthRows {
    height: usize,
    depth: png::BitDepth,
    state: RowState,
}

enum RowState {
    Header(Vec<[u8; HEADER_BYTES]>),
    Payload(Vec<u8>),
    Absent,
    Invalid(StealthPngError),
}

fn bit_at(bytes: &[u8], bit: usize) -> u8 {
    (bytes[bit / 8] >> (7 - bit % 8)) & 1
}

fn store_bit(bytes: &mut [u8], bit: usize, alpha: u8) {
    bytes[bit / 8] |= (alpha & 1) << (7 - bit % 8);
}

impl StealthRows {
    pub(crate) fn new(rows: &png::Reader<impl BufRead + Seek>) -> Self {
        let (width, height) = rows.info().size();
        Self {
            height: height as usize,
            depth: rows.output_color_type().1,
            state: RowState::Header(vec![[0; HEADER_BYTES]; width as usize]),
        }
    }

    pub(crate) fn push(&mut self, y: u32, row: &[u8]) {
        if self.depth == png::BitDepth::Sixteen {
            self.push_alpha(y, row.as_chunks::<8>().0, |pixel| {
                // 隐写位取自 DynamicImage::into_rgba8 舍入后的透明度。
                let alpha = u16::from_be_bytes([pixel[6], pixel[7]]);
                ((u32::from(alpha) + 128) / 257) as u8
            });
        } else {
            self.push_alpha(y, row.as_chunks::<4>().0, |pixel| pixel[3]);
        }
    }

    fn push_alpha<const N: usize>(
        &mut self,
        y: u32,
        row: &[[u8; N]],
        alpha: impl Fn(&[u8; N]) -> u8,
    ) {
        let y = y as usize;
        match &mut self.state {
            RowState::Header(columns) => {
                if y < MAGIC.len() * 8 && alpha(&row[0]) & 1 != bit_at(MAGIC, y) {
                    self.state = RowState::Absent;
                    return;
                }
                for (column, pixel) in columns.iter_mut().zip(row) {
                    store_bit(column, y, alpha(pixel));
                }
                if y + 1 == HEADER_BITS {
                    self.state = RowState::from_header(columns, self.height);
                }
            }
            RowState::Payload(bytes) => {
                let positions = (y - HEADER_BITS..bytes.len() * 8).step_by(self.height);
                for (bit, pixel) in positions.zip(row) {
                    store_bit(bytes, bit, alpha(pixel));
                }
            }
            RowState::Absent | RowState::Invalid(_) => {}
        }
    }

    pub(crate) fn finish(self) -> Result<Option<BTreeMap<String, String>>, StealthPngError> {
        match self.state {
            RowState::Absent => Ok(None),
            RowState::Invalid(error) => Err(error),
            RowState::Header(_) => Err(StealthPngError::Truncated),
            RowState::Payload(bytes) => decode_payload(&bytes, MAX_METADATA_BYTES, |_, _| true),
        }
    }
}

impl RowState {
    fn from_header(columns: &[[u8; HEADER_BYTES]], height: usize) -> Self {
        let capacity = columns.len() * height / 8;
        let len = match payload_length(&columns[0], capacity, MAX_METADATA_BYTES) {
            Ok(Some(len)) => len,
            Ok(None) => return Self::Absent,
            Err(error) => return Self::Invalid(error),
        };
        // 读完第一列的头时，后面各列顶部的载荷位已被暂存。列起点可能落在字节中间。
        let mut bytes = vec![0; len];
        for (x, column) in columns.iter().enumerate().skip(1) {
            let start = x * height - HEADER_BITS;
            if start >= len * 8 {
                break;
            }
            for (y, bit) in (start..len * 8).take(HEADER_BITS).enumerate() {
                store_bit(&mut bytes, bit, bit_at(column, y));
            }
        }
        Self::Payload(bytes)
    }
}

/// 清除所有 Alpha 样本的最低位。每个 Alpha 值最多增加 1，
/// 足以不可逆地破坏 NovelAI 隐写载荷，同时不会产生可见变化。
pub fn scrub_stealth_alpha_lsb(image: &mut RgbaImage) {
    for pixel in image.pixels_mut() {
        pixel.0[3] |= 1;
    }
}

fn extract_bytes(
    image: &RgbaImage,
    byte_offset: usize,
    byte_count: usize,
) -> Result<Vec<u8>, StealthPngError> {
    let height = usize::try_from(image.height()).map_err(|_| StealthPngError::InvalidLength)?;
    let width = usize::try_from(image.width()).map_err(|_| StealthPngError::InvalidLength)?;
    let first_bit = byte_offset
        .checked_mul(8)
        .ok_or(StealthPngError::InvalidLength)?;
    let bit_count = byte_count
        .checked_mul(8)
        .ok_or(StealthPngError::InvalidLength)?;
    if first_bit
        .checked_add(bit_count)
        .is_none_or(|end| end > width.saturating_mul(height))
    {
        return Err(StealthPngError::Truncated);
    }

    let mut output = Vec::with_capacity(byte_count);
    for byte_index in 0..byte_count {
        let mut byte = 0_u8;
        for bit_index in 0..8 {
            let position = first_bit + byte_index * 8 + bit_index;
            let x = position / height;
            let y = position % height;
            byte = (byte << 1) | (image.get_pixel(x as u32, y as u32).0[3] & 1);
        }
        output.push(byte);
    }
    Ok(output)
}

#[cfg(test)]
mod tests {
    use std::io::Write;

    use flate2::{write::GzEncoder, Compression};
    use image::{Rgba, RgbaImage};

    use super::*;

    #[test]
    fn reads_and_scrubs_novelai_alpha_metadata() {
        let metadata = serde_json::json!({
            "Description": "genshin, hutao",
            "Comment": "{\"seed\":42}",
            "Source": "NovelAI"
        });
        let mut encoder = GzEncoder::new(Vec::new(), Compression::default());
        encoder
            .write_all(serde_json::to_string(&metadata).unwrap().as_bytes())
            .unwrap();
        let compressed = encoder.finish().unwrap();
        let mut payload = MAGIC.to_vec();
        payload.extend_from_slice(&u32::try_from(compressed.len() * 8).unwrap().to_be_bytes());
        payload.extend_from_slice(&compressed);

        let mut image = RgbaImage::from_pixel(64, 64, Rgba([10, 20, 30, 255]));
        inject_bytes(&mut image, &payload);
        let parsed = read_stealth_png_metadata_from_rgba(&image)
            .unwrap()
            .unwrap();
        assert_eq!(
            parsed.get("Description").map(String::as_str),
            Some("genshin, hutao")
        );
        assert_eq!(
            parsed.get("Comment").map(String::as_str),
            Some("{\"seed\":42}")
        );

        scrub_stealth_alpha_lsb(&mut image);
        assert!(read_stealth_png_metadata_from_rgba(&image)
            .unwrap()
            .is_none());
        assert!(image.pixels().all(|pixel| pixel.0[3] == 255));
    }

    fn inject_bytes(image: &mut RgbaImage, bytes: &[u8]) {
        let height = image.height() as usize;
        for (position, bit) in bytes
            .iter()
            .flat_map(|byte| (0..8).map(move |shift| (byte >> (7 - shift)) & 1))
            .enumerate()
        {
            let x = position / height;
            let y = position % height;
            let pixel = image.get_pixel_mut(x as u32, y as u32);
            pixel.0[3] = (pixel.0[3] & 0xfe) | bit;
        }
    }
}
