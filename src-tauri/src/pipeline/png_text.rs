//! PNG 文本 chunk 读取器（自 Novelai工具 移植）。
//! 通过 Seek 跳过 IDAT 等像素数据，只读取 tEXt / zTXt / iTXt。

use std::borrow::Cow;
use std::collections::BTreeMap;
use std::fs::File;
use std::io::{Cursor, Read, Seek, SeekFrom};
use std::path::Path;

use flate2::read::ZlibDecoder;
use thiserror::Error;

const PNG_SIGNATURE: &[u8; 8] = b"\x89PNG\r\n\x1a\n";
const MAX_TEXT_CHUNK_BYTES: u32 = 64 * 1024 * 1024;

#[derive(Debug, Error)]
pub enum PngTextError {
    #[error("PNG 读取失败: {0}")]
    Io(#[from] std::io::Error),
    #[error("{0}")]
    Invalid(&'static str),
}

pub fn read_png_text_chunks(
    path: impl AsRef<Path>,
) -> Result<BTreeMap<String, String>, PngTextError> {
    let file = File::open(path.as_ref())?;
    read_png_text_chunks_from_reader(file)
}

pub fn read_png_text_chunks_from_reader(
    mut reader: impl Read + Seek,
) -> Result<BTreeMap<String, String>, PngTextError> {
    let mut signature = [0_u8; 8];
    reader.read_exact(&mut signature)?;
    if &signature != PNG_SIGNATURE {
        return Err(PngTextError::Invalid("不是有效的 PNG 文件"));
    }

    let mut chunks = BTreeMap::new();
    loop {
        let mut header = [0_u8; 8];
        match reader.read_exact(&mut header) {
            Ok(()) => {}
            Err(error) if error.kind() == std::io::ErrorKind::UnexpectedEof => break,
            Err(error) => return Err(error.into()),
        }

        let length = u32::from_be_bytes([header[0], header[1], header[2], header[3]]);
        let chunk_type = [header[4], header[5], header[6], header[7]];

        let is_text_chunk = matches!(&chunk_type, b"tEXt" | b"zTXt" | b"iTXt");
        if !is_text_chunk {
            if &chunk_type == b"IEND" {
                break;
            }
            // 像素数据等无关 chunk 直接跳过（数据 + 4 字节 CRC），避免整文件读取。
            reader.seek(SeekFrom::Current(i64::from(length) + 4))?;
            continue;
        }

        if length > MAX_TEXT_CHUNK_BYTES {
            return Err(PngTextError::Invalid("PNG 文本 chunk 过大"));
        }

        let mut data = vec![0_u8; length as usize];
        reader.read_exact(&mut data)?;
        reader.seek(SeekFrom::Current(4))?;

        let Some((keyword, text)) = parse_text_bytes(&chunk_type, &data, usize::MAX)? else {
            continue;
        };
        // 关键词在块首，未压缩正文在块尾。较长的一段沿用原缓冲区，解压正文已有独立缓冲区。
        let (key, value) = match text {
            Cow::Borrowed(tail) if tail.len() > keyword.len() => {
                let key = keyword.to_vec();
                let start = data.len() - tail.len();
                data.drain(..start);
                (key, data)
            }
            text => {
                let end = keyword.len();
                let value = text.into_owned();
                data.truncate(end);
                (data, value)
            }
        };
        chunks
            .entry(decode_text(key))
            .or_insert_with(|| decode_text(value));
    }

    Ok(chunks)
}

pub(super) fn parse_text_entry(
    kind: &[u8; 4],
    data: &[u8],
    limit: usize,
) -> Result<Option<(String, String)>, PngTextError> {
    let entry = parse_text_bytes(kind, data, limit)?;
    Ok(entry.map(|(key, text)| (decode_text(key.to_vec()), decode_text(text.into_owned()))))
}

fn parse_text_bytes<'a>(
    kind: &[u8; 4],
    data: &'a [u8],
    limit: usize,
) -> Result<Option<(&'a [u8], Cow<'a, [u8]>)>, PngTextError> {
    let Some((keyword, rest)) = split_once_nul(data) else {
        return Ok(None);
    };
    let text = match kind {
        b"tEXt" => Some(Cow::Borrowed(rest)),
        b"zTXt" => parse_compressed_text_chunk(rest, limit)?.map(Cow::Owned),
        b"iTXt" => parse_international_text_chunk(rest, limit)?,
        _ => None,
    };
    Ok(text.map(|text| (keyword, text)))
}

fn parse_compressed_text_chunk(
    rest: &[u8],
    limit: usize,
) -> Result<Option<Vec<u8>>, PngTextError> {
    let Some((&method, compressed)) = rest.split_first() else {
        return Ok(None);
    };
    if method != 0 {
        return Err(PngTextError::Invalid("zTXt 使用了不支持的压缩方法"));
    }

    inflate_zlib(compressed, limit)
        .map(Some)
        .map_err(|_| PngTextError::Invalid("无法解压 zTXt 文本"))
}

fn parse_international_text_chunk(
    rest: &[u8],
    limit: usize,
) -> Result<Option<Cow<'_, [u8]>>, PngTextError> {
    if rest.len() < 2 {
        return Ok(None);
    }

    let compression_flag = rest[0];
    let compression_method = rest[1];
    if compression_flag > 1 {
        return Err(PngTextError::Invalid("iTXt 使用了不支持的压缩标记"));
    }
    if compression_flag == 1 && compression_method != 0 {
        return Err(PngTextError::Invalid("iTXt 使用了不支持的压缩方法"));
    }

    let Some((_language_tag, after_language)) = split_once_nul(&rest[2..]) else {
        return Ok(None);
    };
    let Some((_translated_keyword, text_bytes)) = split_once_nul(after_language) else {
        return Ok(None);
    };

    let text = if compression_flag == 1 {
        Cow::Owned(
            inflate_zlib(text_bytes, limit)
                .map_err(|_| PngTextError::Invalid("无法解压 iTXt 文本"))?,
        )
    } else {
        Cow::Borrowed(text_bytes)
    };
    Ok(Some(text))
}

fn split_once_nul(data: &[u8]) -> Option<(&[u8], &[u8])> {
    let index = data.iter().position(|byte| *byte == 0)?;
    Some((&data[..index], &data[index + 1..]))
}

fn inflate_zlib(data: &[u8], limit: usize) -> Result<Vec<u8>, std::io::Error> {
    let decoder = ZlibDecoder::new(Cursor::new(data));
    let mut output = Vec::new();
    decoder.take((limit as u64).saturating_add(1)).read_to_end(&mut output)?;
    if output.len() > limit {
        return Err(std::io::Error::other("PNG 文本解压后过大"));
    }
    Ok(output)
}

fn decode_text(mut data: Vec<u8>) -> String {
    data.shrink_to_fit();
    String::from_utf8(data).unwrap_or_else(|error| {
        let bytes = error.as_bytes();
        // Latin-1 的每个非 ASCII 字节转成 UTF-8 时多占一字节。
        let extra = bytes.iter().filter(|byte| !byte.is_ascii()).count();
        let mut text = String::with_capacity(bytes.len() + extra);
        text.extend(bytes.iter().copied().map(char::from));
        text
    })
}

#[cfg(test)]
mod tests {
    use std::io::{Cursor, Write};

    use flate2::Compression;
    use flate2::write::ZlibEncoder;

    use super::read_png_text_chunks_from_reader;

    #[test]
    fn reads_text_chunks() {
        let png = png_with_chunks(vec![chunk(b"tEXt", b"Description\0artist:test")]);

        let chunks = read_png_text_chunks_from_reader(Cursor::new(png)).unwrap();

        assert_eq!(chunks.get("Description"), Some(&"artist:test".to_string()));
    }

    #[test]
    fn reads_compressed_text_chunks() {
        let compressed = zlib_bytes(b"{\"prompt\":\"artist:z\"}");
        let mut data = b"Comment\0".to_vec();
        data.push(0);
        data.extend(compressed);
        let png = png_with_chunks(vec![chunk(b"zTXt", &data)]);

        let chunks = read_png_text_chunks_from_reader(Cursor::new(png)).unwrap();

        assert_eq!(
            chunks.get("Comment"),
            Some(&"{\"prompt\":\"artist:z\"}".to_string())
        );
    }

    #[test]
    fn reads_international_text_chunks() {
        let mut data = b"Comment\0".to_vec();
        data.push(0);
        data.push(0);
        data.extend(b"zh-CN\0");
        data.extend(b"Comment\0");
        data.extend("中文提示词".as_bytes());
        let png = png_with_chunks(vec![chunk(b"iTXt", &data)]);

        let chunks = read_png_text_chunks_from_reader(Cursor::new(png)).unwrap();

        assert_eq!(chunks.get("Comment"), Some(&"中文提示词".to_string()));
    }

    #[test]
    fn skips_large_non_text_chunks_and_reads_following_text() {
        let big_idat = vec![0_u8; 4 * 1024 * 1024];
        let png = png_with_chunks(vec![
            chunk(b"IDAT", &big_idat),
            chunk(b"tEXt", b"Description\0artist:after-idat"),
        ]);

        let chunks = read_png_text_chunks_from_reader(Cursor::new(png)).unwrap();

        assert_eq!(
            chunks.get("Description"),
            Some(&"artist:after-idat".to_string())
        );
    }

    fn png_with_chunks(chunks: Vec<Vec<u8>>) -> Vec<u8> {
        let mut png = b"\x89PNG\r\n\x1a\n".to_vec();
        for chunk in chunks {
            png.extend(chunk);
        }
        png.extend(chunk(b"IEND", &[]));
        png
    }

    fn chunk(chunk_type: &[u8; 4], data: &[u8]) -> Vec<u8> {
        let mut output = Vec::new();
        output.extend((data.len() as u32).to_be_bytes());
        output.extend(chunk_type);
        output.extend(data);
        output.extend(0_u32.to_be_bytes());
        output
    }

    fn zlib_bytes(data: &[u8]) -> Vec<u8> {
        let mut encoder = ZlibEncoder::new(Vec::new(), Compression::default());
        encoder.write_all(data).unwrap();
        encoder.finish().unwrap()
    }
}
