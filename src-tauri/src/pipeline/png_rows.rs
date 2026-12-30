//! 大幅静态 PNG 逐行采样，保留 image 0.25.10 的缩放边界、加权顺序和取整方式。

use std::io::{BufRead, Seek};

use image::error::{DecodingError, LimitError, LimitErrorKind, ParameterError, ParameterErrorKind};
use image::{DynamicImage, ImageError, ImageFormat, ImageResult, Limits, RgbImage, RgbaImage};
use png::{BitDepth, ColorType, Reader};

const SIDE: usize = 32;

fn eligible(width: u32, height: u32) -> bool {
    // 限定行宽和权重表长度。3 行 RGBA 浮点中间结果最多占 1.5 MiB。
    // 第一列须容得下完整的 152 位隐写头。
    (32..=32768).contains(&width)
        && (192..=32768).contains(&height)
        && u64::from(width) * u64::from(height) >= 192 * 192
}

fn decode_error(error: png::DecodingError) -> ImageError {
    match error {
        png::DecodingError::IoError(error) => ImageError::IoError(error),
        png::DecodingError::Parameter(_) => ImageError::Parameter(ParameterError::from_kind(
            ParameterErrorKind::Generic(error.to_string()),
        )),
        png::DecodingError::LimitsExceeded => {
            ImageError::Limits(LimitError::from_kind(LimitErrorKind::InsufficientMemory))
        }
        _ => ImageError::Decoding(DecodingError::new(ImageFormat::Png.into(), error)),
    }
}

fn wrong_size() -> ImageError {
    ImageError::Parameter(ParameterError::from_kind(
        ParameterErrorKind::DimensionMismatch,
    ))
}

/// 只在输入已确认为 PNG 时调用。None 表示需回到文件开头走通用解码。
pub(crate) fn open<R: BufRead + Seek>(input: R) -> ImageResult<Option<Reader<R>>> {
    let mut limits = Limits::default();
    let bytes = usize::try_from(limits.max_alloc.unwrap_or(u64::MAX)).unwrap_or(usize::MAX);
    let mut decoder = png::Decoder::new_with_limits(input, png::Limits { bytes });
    // 这里只采样像素。文字由 png_text 单独解析，避免每个等待解码的任务再保留一份。
    decoder.set_ignore_text_chunk(true);
    decoder.set_ignore_iccp_chunk(true);
    let header = decoder.read_header_info().map_err(decode_error)?;
    limits.check_dimensions(header.width, header.height)?;
    if header.interlaced || !eligible(header.width, header.height) {
        return Ok(None);
    }
    decoder.set_transformations(png::Transformations::EXPAND);
    let reader = decoder.read_info().map_err(decode_error)?;
    if reader.info().animation_control.is_some()
        || reader.info().frame_control.is_some()
        || !matches!(
            reader.output_color_type(),
            (ColorType::Rgb | ColorType::Rgba, BitDepth::Eight)
        )
    {
        return Ok(None);
    }
    // 即使不分配整帧，也沿用 ImageReader::decode 的原始像素字节上限。
    limits.reserve_usize(reader.output_buffer_size().ok_or_else(wrong_size)?)?;
    Ok(Some(reader))
}

pub(crate) fn frame_bytes<R: BufRead + Seek>(reader: &Reader<R>) -> u64 {
    let (width, height) = reader.info().size();
    u64::from(width) * u64::from(height) * reader.output_color_type().0.samples() as u64
}

/// 行号从 0 开始。末行回调后仍可能校验失败，仅在返回 Ok 时使用收集的数据。
pub(crate) fn visit_rows<R: BufRead + Seek>(
    mut reader: Reader<R>,
    mut visit: impl FnMut(u32, &[u8]),
) -> ImageResult<()> {
    let (width, height) = reader.info().size();
    let stride = width as usize * reader.output_color_type().0.samples();
    let mut y = 0;
    while let Some(row) = reader.next_row().map_err(decode_error)? {
        if row.data().len() != stride || y >= height {
            return Err(wrong_size());
        }
        visit(y, row.data());
        y += 1;
    }
    if y != height {
        return Err(wrong_size());
    }
    Ok(())
}

fn pixels(width: u32, height: u32, channels: usize, data: Vec<u8>) -> ImageResult<DynamicImage> {
    if channels == 3 {
        RgbImage::from_raw(width, height, data).map(DynamicImage::ImageRgb8)
    } else {
        RgbaImage::from_raw(width, height, data).map(DynamicImage::ImageRgba8)
    }
    .ok_or_else(wrong_size)
}

pub(crate) fn decode_frame<R: BufRead + Seek>(mut reader: Reader<R>) -> ImageResult<DynamicImage> {
    let (width, height) = reader.info().size();
    let channels = reader.output_color_type().0.samples();
    let mut data = vec![0; reader.output_buffer_size().ok_or_else(wrong_size)?];
    reader.next_frame(&mut data).map_err(decode_error)?;
    pixels(width, height, channels, data)
}

// imageops::thumbnail 两端分别向上取整。这里只缩小，每个区间至少有一个源像素。
fn spans(length: u32, target: u32) -> impl Iterator<Item = std::ops::Range<u32>> {
    let ratio = length as f32 / target as f32;
    (0..target).map(move |i| {
        let position = i as f32 * ratio;
        let start = (position.ceil() as u32).min(length - 1);
        let end = ((position + ratio).ceil() as u32).clamp(start + 1, length);
        start..end
    })
}

pub(crate) fn thumbnail_bytes<R: BufRead + Seek>(reader: &Reader<R>, max_edge: u32) -> u64 {
    // 估算源行、解码缓冲、列和，以及输出像素和编码缓冲。原始整帧不驻留。
    let channels = reader.output_color_type().0.samples() as u64;
    let line = u64::from(reader.info().width) * channels;
    let output = u64::from(max_edge).pow(2) * channels;
    8 * line + 3 * output
}

pub(crate) fn thumbnail<R: BufRead + Seek>(
    mut reader: Reader<R>,
    max_edge: u32,
) -> ImageResult<DynamicImage> {
    let (width, height) = reader.info().size();
    let channels = reader.output_color_type().0.samples();
    let scale = (f64::from(max_edge) / f64::from(width.max(height))).min(1.0);
    let scaled = |n| ((f64::from(n) * scale).round() as u32).max(1);
    let (out_width, out_height) = (scaled(width), scaled(height));
    let mut output = Vec::with_capacity(out_width as usize * out_height as usize * channels);

    // 即使全图缩到一行，也只保留上次读出的像素行和每列的通道和。
    let mut row = vec![0u8; width as usize * channels];
    let mut columns = vec![0u32; row.len()];
    let mut next = 0;
    for band in spans(height, out_height) {
        columns.fill(0);
        let rows = band.len() as u64;
        for y in band {
            // 浮点取整可能让相邻区间重复或跳过一行。
            while next <= y {
                reader
                    .read_row(&mut row)
                    .map_err(decode_error)?
                    .ok_or_else(wrong_size)?;
                next += 1;
            }
            for (sum, &sample) in columns.iter_mut().zip(&row) {
                *sum += u32::from(sample);
            }
        }
        for span in spans(width, out_width) {
            let count = span.len() as u64 * rows;
            let mut sums = [count / 2; 4];
            let start = span.start as usize * channels;
            let end = span.end as usize * channels;
            for pixel in columns[start..end].chunks_exact(channels) {
                for c in 0..channels {
                    sums[c] += u64::from(pixel[c]);
                }
            }
            output.extend(sums[..channels].iter().map(|v| (v / count) as u8));
        }
    }
    // 读到 None 才会校验末尾的 IDAT 数据。
    if reader.read_row(&mut row).map_err(decode_error)?.is_some() {
        return Err(wrong_size());
    }
    pixels(out_width, out_height, channels, output)
}

fn triangle_weights(length: usize) -> [(usize, Vec<f32>); SIDE] {
    let ratio = length as f32 / SIDE as f32;
    let radius = ratio.max(1.0);
    std::array::from_fn(|dst| {
        let center = (dst as f32 + 0.5) * ratio;
        let start = ((center - radius).floor() as usize).min(length - 1);
        let end = ((center + radius).ceil() as usize).clamp(start + 1, length);
        let mut weights: Vec<_> = (start..end)
            .map(|i| (1.0 - ((i as f32 - (center - 0.5)) / radius).abs()).max(0.0))
            .collect();
        let total: f32 = weights.iter().sum();
        for weight in &mut weights {
            *weight /= total;
        }
        (start, weights)
    })
}

pub(crate) fn hash_sample<R: BufRead + Seek>(
    reader: Reader<R>,
    mut visit: impl FnMut(u32, &[u8]),
) -> ImageResult<DynamicImage> {
    let (width, height) = reader.info().size();
    let channels = reader.output_color_type().0.samples();
    let stride = width as usize * channels;
    // 与 resize_exact(Triangle) 一样先纵向、再横向，最后才舍入为 u8。
    let vertical = triangle_weights(height as usize);
    let horizontal = triangle_weights(width as usize);
    let mut output = Vec::with_capacity(SIDE * SIDE * channels);
    let mut finish_row = |row: &[f32]| {
        for (start, weights) in &horizontal {
            let mut sums = [0.0f32; 4];
            for (pixel, weight) in row[channels * start..].chunks_exact(channels).zip(weights) {
                for c in 0..channels {
                    sums[c] += pixel[c] * weight;
                }
            }
            output.extend(sums[..channels].iter().map(|v| v.round() as u8));
        }
    };

    // 三角核跨两个采样间距，边界向外取整后，同一源行最多落入三个相邻区间。
    const ACTIVE: usize = 3;
    let mut rows: [Vec<f32>; ACTIVE] = std::array::from_fn(|_| vec![0.0; stride]);
    visit_rows(reader, |y, data| {
        visit(y, data);
        for (dst, (start, weights)) in vertical.iter().enumerate() {
            let offset = (y as usize).wrapping_sub(*start);
            let Some(&weight) = weights.get(offset) else {
                continue;
            };
            let row = &mut rows[dst % ACTIVE];
            for (sum, &sample) in row.iter_mut().zip(data) {
                *sum += f32::from(sample) * weight;
            }
            if offset + 1 == weights.len() {
                finish_row(row);
                row.fill(0.0);
            }
        }
    })?;
    pixels(SIDE as u32, SIDE as u32, channels, output)
}
