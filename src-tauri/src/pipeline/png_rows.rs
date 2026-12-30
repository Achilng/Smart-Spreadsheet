use std::io::{self, BufRead, Seek, Write};

use image::error::{DecodingError, LimitError, LimitErrorKind, ParameterError, ParameterErrorKind};
use image::{DynamicImage, ImageError, ImageFormat, ImageResult, Limits, RgbImage, RgbaImage};
use png::{BitDepth, ColorType, Reader};

const SIDE: usize = 32;
pub(super) const MIN_HEIGHT: u32 = 192;

fn eligible(width: u32, height: u32) -> bool {
    (32..=32768).contains(&width)
        && (MIN_HEIGHT..=32768).contains(&height)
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

pub(crate) fn open<R: BufRead + Seek>(input: R) -> ImageResult<Option<Reader<R>>> {
    open_with_limits(input, Limits::default())
}

pub(crate) fn open_for_analysis<R: BufRead + Seek>(input: R) -> ImageResult<Option<Reader<R>>> {
    Ok(open_for(input, Limits::default(), Purpose::Analysis)?.map(|(reader, _)| reader))
}

pub(crate) fn open_with_limits<R: BufRead + Seek>(
    input: R,
    limits: Limits,
) -> ImageResult<Option<Reader<R>>> {
    Ok(open_for(input, limits, Purpose::EightBit)?.map(|(reader, _)| reader))
}

#[derive(Clone, Copy)]
pub(crate) enum Purpose {
    EightBit,
    Analysis,
    Thumbnail(u32),
    Preview(u32),
}

pub(crate) fn open_for<R: BufRead + Seek>(
    input: R,
    mut limits: Limits,
    purpose: Purpose,
) -> ImageResult<Option<(Reader<R>, bool)>> {
    let bytes = usize::try_from(limits.max_alloc.unwrap_or(u64::MAX)).unwrap_or(usize::MAX);
    let mut decoder = png::Decoder::new_with_limits(input, png::Limits { bytes });
    decoder.set_ignore_text_chunk(true);
    decoder.set_ignore_iccp_chunk(true);
    let header = decoder.read_header_info().map_err(decode_error)?;
    limits.check_dimensions(header.width, header.height)?;
    if header.interlaced || !eligible(header.width, header.height) {
        return Ok(None);
    }
    let rgb = matches!(header.color_type, ColorType::Rgb | ColorType::Rgba);
    let stream = if let Purpose::Preview(edge) = purpose {
        const MIN_STREAMED_8BIT_PREVIEW_PIXELS: u32 = 1024 * 512;
        let (width, height) = preview_size(header.size(), edge);
        (width * height >= MIN_STREAMED_8BIT_PREVIEW_PIXELS
            || header.bit_depth == BitDepth::Sixteen)
            && header.width * header.height >= 1024 * 1024
            && rgb
    } else {
        false
    };
    let preserve_16 = header.bit_depth == BitDepth::Sixteen
        && rgb
        && match purpose {
            Purpose::EightBit => false,
            Purpose::Analysis => true,
            Purpose::Thumbnail(edge) => can_thumbnail_16(header.size(), edge),
            Purpose::Preview(_) => stream,
        };
    if preserve_16 {
        decoder.set_ignore_text_chunk(false);
        decoder.set_ignore_iccp_chunk(false);
    }
    decoder.set_transformations(png::Transformations::EXPAND);
    let reader = decoder.read_info().map_err(decode_error)?;
    if reader.info().animation_control.is_some()
        || reader.info().frame_control.is_some()
        || (!preserve_16
            && !matches!(
                reader.output_color_type(),
                (ColorType::Rgb | ColorType::Rgba, BitDepth::Eight)
            ))
    {
        return Ok(None);
    }
    // 即使不分配整帧，也沿用 ImageReader::decode 的原始像素字节上限。
    limits.reserve_usize(reader.output_buffer_size().ok_or_else(wrong_size)?)?;
    Ok(Some((reader, stream)))
}

pub(crate) enum Preview<W> {
    Encoded(W, usize),
    Retry(png::DeflateCompression),
}

const PNG_BLOCK: usize = 128 * 1024;

// png 在析构时可能忽略末块写入错误。即使不再保存数据也继续计数，返回前核对长度。
struct PreviewBuffer<W> {
    retained: std::cell::RefCell<Option<io::Result<W>>>,
    written: std::cell::Cell<usize>,
    limit: usize,
}

impl<W: Write> PreviewBuffer<W> {
    fn new(limit: usize, output: W) -> Self {
        Self {
            retained: std::cell::RefCell::new(Some(Ok(output))),
            written: Default::default(),
            limit,
        }
    }

    fn finish(self) -> ImageResult<Preview<W>> {
        let written = self.written.get();
        if written == 0 || written > self.limit {
            return Err(io::Error::other("PNG 预览数据写入不完整").into());
        }
        let mut output = self.retained.into_inner().expect("保留的预览编码")?;
        output.flush()?;
        Ok(Preview::Encoded(output, written))
    }
}

impl<W: Write> Write for &PreviewBuffer<W> {
    fn write(&mut self, data: &[u8]) -> io::Result<usize> {
        let total = self.written.get() + data.len();
        self.written.set(total);
        if total <= self.limit
            && let Some(retained) = self.retained.borrow_mut().as_mut()
            && let Ok(output) = retained
            && let Err(error) = output.write_all(data)
        {
            *retained = Err(error);
        }
        Ok(data.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

fn preview_blocks<R: BufRead + Seek>(
    rows: &mut Reader<R>,
    size: (u32, u32),
    mut send: impl FnMut(&mut Vec<u8>) -> io::Result<()>,
) -> ImageResult<()> {
    let (color, depth) = rows.output_color_type();
    let stride = rows.output_line_size(size.0).ok_or_else(wrong_size)?;
    let mut band = Thumbnail::for_output(rows.info().size(), color.samples(), size, 0);
    while let Some(row) = rows.next_row().map_err(decode_error)? {
        if band.output.capacity() == 0 {
            band.output.try_reserve_exact(PNG_BLOCK + 2 * stride).map_err(io::Error::other)?;
        }
        if depth == BitDepth::Sixteen {
            band.push_samples::<2>(row.data());
        } else {
            band.push(row.data());
        }
        if band.output.len() >= PNG_BLOCK {
            send(&mut band.output)?;
            band.output.clear();
        }
    }
    if !band.output.is_empty() {
        send(&mut band.output)?;
    }
    Ok(())
}

fn can_overlap_preview() -> bool {
    #[cfg(windows)]
    {
        use windows_sys::Win32::System::Threading::{GetCurrentProcess, GetProcessAffinityMask};
        let (mut process, mut system) = (0, 0);
        // Windows 上 available_parallelism 可能忽略本进程的 CPU 亲和性。
        let ok = unsafe { GetProcessAffinityMask(GetCurrentProcess(), &mut process, &mut system) };
        if ok != 0 && process.count_ones() < 2 {
            return false;
        }
    }
    std::thread::available_parallelism().is_ok_and(|n| n.get() > 1)
}

fn stream_preview<R: BufRead + Seek + Send>(
    rows: &mut Reader<R>,
    size: (u32, u32),
    mut write: impl FnMut(&[u8]) -> io::Result<()>,
) -> ImageResult<()> {
    if can_overlap_preview() {
        let result = std::thread::scope(|scope| {
            let (tx, rx) = std::sync::mpsc::sync_channel(1);
            let source = &mut *rows;
            let decoder = std::thread::Builder::new().spawn_scoped(scope, move || {
                preview_blocks(source, size, |data| {
                    tx.send(std::mem::take(data)).map_err(|_| io::ErrorKind::BrokenPipe.into())
                })
            }).ok()?;
            for data in rx {
                if let Err(error) = write(&data) {
                    return Some(Err(error.into()));
                }
            }
            Some(decoder.join().unwrap_or_else(|_| Err(io::Error::other("预览解码线程异常退出").into())))
        });
        if let Some(result) = result {
            return result;
        }
    }
    preview_blocks(rows, size, |data| write(data))
}

pub(crate) fn write_preview<R: BufRead + Seek + Send, W: Write>(
    mut rows: Reader<R>,
    size: (u32, u32),
    capacity: usize,
    allow_first_block_fallback: bool,
    retry: Option<png::DeflateCompression>,
    output: impl Fn() -> W,
) -> ImageResult<Preview<W>> {
    use png::DeflateCompression::{FdeflateUltraFast, NoCompression};

    let (width, height) = size;
    let (color, depth) = rows.output_color_type();
    let primary = PreviewBuffer::new(capacity, output());
    let plain = PreviewBuffer::new(capacity, output());
    let encode = |output, compression| {
        let mut encoder = png::Encoder::new(output, width, height);
        encoder.set_color(color);
        encoder.set_depth(depth);
        encoder.set_deflate_compression(compression);
        encoder.set_filter(if matches!(compression, NoCompression) {
            png::Filter::NoFilter
        } else {
            png::Filter::Adaptive
        });
        encoder.write_header().map_err(io::Error::from)
    };
    let mut first = encode(&primary, retry.unwrap_or(FdeflateUltraFast))?;
    let mut second = encode(&plain, NoCompression)?;
    let mut stream = first.stream_writer_with_size(PNG_BLOCK).map_err(io::Error::from)?;
    {
        let mut first_block_fallback =
            (allow_first_block_fallback && retry.is_none()).then_some(&mut second);
        let mut backup = None;
        stream_preview(&mut rows, size, |data| {
            stream.write_all(data)?;
            if let Some(writer) = first_block_fallback.take()
                && primary.written.get() >= PNG_BLOCK
            {
                drop(primary.retained.take());
                backup = Some(writer.stream_writer_with_size(PNG_BLOCK).map_err(io::Error::from)?);
            }
            if let Some(raw) = &mut backup {
                raw.write_all(data)?;
            }
            Ok(())
        })?;
        if let Some(raw) = backup {
            raw.finish().map_err(io::Error::from)?;
        }
    }
    stream.finish().map_err(io::Error::from)?;
    first.finish().map_err(io::Error::from)?;
    second.finish().map_err(io::Error::from)?;

    let fits = primary.written.get() <= capacity;
    let kept_primary = primary.retained.borrow().is_some();
    match (fits, kept_primary) {
        (true, true) => primary.finish(),
        (false, false) => plain.finish(),
        _ if retry.is_some() => Err(io::Error::other("PNG 预览数据超过上限").into()),
        (true, false) => Ok(Preview::Retry(FdeflateUltraFast)),
        (false, true) => Ok(Preview::Retry(NoCompression)),
    }
}

pub(crate) fn fallback<R: BufRead + Seek>(mut input: R) -> std::io::Result<image::ImageReader<R>> {
    input.rewind()?;
    Ok(image::ImageReader::with_format(input, ImageFormat::Png))
}

pub(crate) fn frame_bytes<R: BufRead + Seek>(reader: &Reader<R>) -> u64 {
    reader.output_buffer_size().expect("已校验 PNG 帧大小") as u64
}

/// 行号从 0 开始。末行回调后仍可能校验失败，仅在返回 Ok 时使用收集的数据。
pub(crate) fn visit_rows<R: BufRead + Seek>(
    mut reader: Reader<R>,
    mut visit: impl FnMut(u32, &[u8]),
) -> ImageResult<()> {
    let (width, height) = reader.info().size();
    let stride = reader.output_line_size(width).ok_or_else(wrong_size)?;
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

fn pixels16(width: u32, height: u32, channels: usize, data: Vec<u16>) -> ImageResult<DynamicImage> {
    if channels == 3 {
        image::ImageBuffer::from_raw(width, height, data).map(DynamicImage::ImageRgb16)
    } else {
        image::ImageBuffer::from_raw(width, height, data).map(DynamicImage::ImageRgba16)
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

pub(crate) fn preview_size((width, height): (u32, u32), max_edge: u32) -> (u32, u32) {
    let scale = (f64::from(max_edge) / f64::from(width.max(height))).min(1.0);
    let scaled = |n| ((f64::from(n) * scale).round() as u32).max(1);
    (scaled(width), scaled(height))
}

fn can_thumbnail_16((width, height): (u32, u32), max_edge: u32) -> bool {
    if width.max(height) <= max_edge {
        return false;
    }
    let (w, h) = preview_size((width, height), max_edge);
    // image::thumbnail 用 u32 累加 16 位样本和舍入偏移，溢出时仍交给原实现。
    let largest = |n, target| spans(n, target).map(|span| span.len()).max().unwrap_or(0);
    largest(width, w) * largest(height, h) <= 65_536
}

pub(crate) fn thumbnail_bytes<R: BufRead + Seek>(reader: &Reader<R>, max_edge: u32) -> u64 {
    let pixel_bytes = reader.output_line_size(1).expect("已校验 PNG 行宽") as u64;
    let line = u64::from(reader.info().width) * pixel_bytes;
    let output = u64::from(max_edge).pow(2) * pixel_bytes;
    const ROW_BUFFERS: u64 = 8;
    const PIXEL_AND_ENCODING_BUFFERS: u64 = 3;
    ROW_BUFFERS * line + PIXEL_AND_ENCODING_BUFFERS * output
}

pub(crate) struct Thumbnail {
    channels: usize,
    across: Vec<std::ops::Range<u32>>,
    bands: Vec<std::ops::Range<u32>>,
    input_row: u32,
    next_band: usize,
    columns: Option<Vec<u32>>,
    output: Vec<u8>,
}

impl Thumbnail {
    pub(crate) fn new<R: BufRead + Seek>(reader: &Reader<R>, max_edge: u32) -> Self {
        let (width, height) = reader.info().size();
        let channels = reader.output_color_type().0.samples();
        Self::from_dimensions(width, height, channels, max_edge)
    }

    pub(crate) fn rgb(width: u32, height: u32, max_edge: u32) -> Self {
        Self::from_dimensions(width, height, 3, max_edge)
    }

    fn from_dimensions(width: u32, height: u32, channels: usize, max_edge: u32) -> Self {
        let size = preview_size((width, height), max_edge);
        let capacity = size.0 as usize * size.1 as usize * channels;
        Self::for_output((width, height), channels, size, capacity)
    }

    fn for_output(
        (width, height): (u32, u32),
        channels: usize,
        (out_width, out_height): (u32, u32),
        capacity: usize,
    ) -> Self {
        debug_assert!(matches!(channels, 3 | 4));
        let resize = width != out_width || height != out_height;
        Self {
            channels,
            across: spans(width, out_width).collect(),
            bands: spans(height, out_height).collect(),
            input_row: 0,
            next_band: 0,
            columns: resize.then(|| vec![0; width as usize * channels]),
            output: Vec::with_capacity(capacity),
        }
    }

    pub(crate) fn push(&mut self, row: &[u8]) {
        self.push_samples::<1>(row);
    }

    fn push_samples<const BYTES: usize>(&mut self, row: &[u8]) {
        if self.channels == 4 {
            self.push_row::<4, BYTES>(row);
        } else {
            self.push_row::<3, BYTES>(row);
        }
    }

    fn push_row<const CHANNELS: usize, const BYTES: usize>(&mut self, row: &[u8]) {
        let y = self.input_row;
        self.input_row += 1;
        let Some(columns) = &mut self.columns else {
            self.output.extend_from_slice(row);
            return;
        };
        debug_assert_eq!(row.len(), columns.len() * BYTES);
        // 浮点取整可能让相邻区间重复或跳过一行。
        while let Some(band) = self.bands.get(self.next_band)
            && band.contains(&y)
        {
            if BYTES == 2 {
                for (sum, pair) in columns.iter_mut().zip(row.chunks_exact(2)) {
                    *sum += u32::from(u16::from_be_bytes([pair[0], pair[1]]));
                }
            } else {
                for (sum, &sample) in columns.iter_mut().zip(row) {
                    *sum += u32::from(sample);
                }
            }
            if y + 1 < band.end {
                break;
            }
            let row_start = self.output.len();
            let pixel_bytes = CHANNELS * BYTES;
            self.output.resize(row_start + self.across.len() * pixel_bytes, 0);
            let destinations = self.output[row_start..].chunks_exact_mut(pixel_bytes);
            for (span, destination) in self.across.iter().zip(destinations) {
                let count = span.len() as u64 * band.len() as u64;
                let mut sums = [count / 2; CHANNELS];
                let start = span.start as usize * CHANNELS;
                let end = span.end as usize * CHANNELS;
                for pixel in columns[start..end].chunks_exact(CHANNELS) {
                    for c in 0..CHANNELS {
                        sums[c] += u64::from(pixel[c]);
                    }
                }
                let averages = if count.is_power_of_two() {
                    sums.map(|v| v >> count.trailing_zeros())
                } else {
                    sums.map(|v| v / count)
                };
                if BYTES == 2 {
                    for (out, value) in destination.chunks_exact_mut(2).zip(averages) {
                        out.copy_from_slice(&(value as u16).to_be_bytes());
                    }
                } else {
                    destination.copy_from_slice(&averages.map(|v| v as u8));
                }
            }
            self.next_band += 1;
            columns.fill(0);
        }
    }

    pub(crate) fn finish(self) -> ImageResult<DynamicImage> {
        pixels(
            self.across.len() as u32,
            self.bands.len() as u32,
            self.channels,
            self.output,
        )
    }
}

pub(crate) fn thumbnail<R: BufRead + Seek>(
    reader: Reader<R>,
    max_edge: u32,
) -> ImageResult<DynamicImage> {
    let (color, depth) = reader.output_color_type();
    if depth == BitDepth::Sixteen {
        let source = reader.info().size();
        let size = preview_size(source, max_edge);
        let capacity = reader.output_line_size(size.0).ok_or_else(wrong_size)? * size.1 as usize;
        let mut image = Thumbnail::for_output(source, color.samples(), size, capacity);
        visit_rows(reader, |_, row| image.push_samples::<2>(row))?;
        let samples = image.output.as_chunks::<2>().0.iter().map(|&pair| u16::from_be_bytes(pair));
        return pixels16(size.0, size.1, color.samples(), samples.collect());
    }
    let mut image = Thumbnail::new(&reader, max_edge);
    visit_rows(reader, |_, row| image.push(row))?;
    image.finish()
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
    visit: impl FnMut(u32, &[u8]),
) -> ImageResult<DynamicImage> {
    let (color, depth) = reader.output_color_type();
    let side = SIDE as u32;
    if depth == BitDepth::Sixteen {
        let output = triangle_sample(reader, visit, |v| v.round() as u16)?;
        pixels16(side, side, color.samples(), output)
    } else {
        let output = triangle_sample(reader, visit, |v| v.round() as u8)?;
        pixels(side, side, color.samples(), output)
    }
}

fn triangle_sample<R: BufRead + Seek, T>(
    reader: Reader<R>,
    mut visit: impl FnMut(u32, &[u8]),
    round: impl Fn(f32) -> T,
) -> ImageResult<Vec<T>> {
    let (width, height) = reader.info().size();
    let (color, depth) = reader.output_color_type();
    let channels = color.samples();
    let stride = width as usize * channels;
    // 与 resize_exact(Triangle) 一样先纵向、再横向，最后才按源图位深舍入。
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
            output.extend(sums[..channels].iter().map(|&v| round(v)));
        }
    };

    const MAX_OVERLAPPING_ROWS: usize = 3;
    let mut rows: [Vec<f32>; MAX_OVERLAPPING_ROWS] =
        std::array::from_fn(|_| vec![0.0; stride]);
    visit_rows(reader, |y, data| {
        visit(y, data);
        for (dst, (start, weights)) in vertical.iter().enumerate() {
            let offset = (y as usize).wrapping_sub(*start);
            let Some(&weight) = weights.get(offset) else {
                continue;
            };
            let row = &mut rows[dst % MAX_OVERLAPPING_ROWS];
            if depth == BitDepth::Sixteen {
                for (sum, &pair) in row.iter_mut().zip(data.as_chunks::<2>().0) {
                    *sum += f32::from(u16::from_be_bytes(pair)) * weight;
                }
            } else {
                for (sum, &sample) in row.iter_mut().zip(data) {
                    *sum += f32::from(sample) * weight;
                }
            }
            if offset + 1 == weights.len() {
                finish_row(row);
                row.fill(0.0);
            }
        }
    })?;
    Ok(output)
}
