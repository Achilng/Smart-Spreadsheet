//! 决定一行图片读哪个文件：原位置的原图，还是库里自己存的副本。
//!
//! 原位置的文件只有在“大小和修改时间都和记录一致”时才可信：
//! 原图被移走后同名位置可能已经是另一张图，不能拿来显示或导出。
//! 读取顺序：可信的原图 → 库内完整副本 → 无法核对的原图（很早的数据没记大小）
//! → 库内缩略图副本（历史表格导入）。
use super::DataDirectory;
use crate::db::{ContentHashCandidate, RowImageLocator};
use crate::pipeline::scan::modified_nanos;
use std::fs;
use std::io;
use std::path::PathBuf;

pub(super) fn resolve_hash_candidate_path(
    directory: &DataDirectory,
    candidate: &ContentHashCandidate,
) -> Result<PathBuf, io::Error> {
    if let Some(path) = nonempty(candidate.image_path.as_deref()).map(PathBuf::from)
        && path.is_file()
    {
        return Ok(path);
    }
    if let Some(relative) = nonempty(candidate.stored_image_path.as_deref()) {
        let path = directory.root().join(relative);
        if path.is_file() {
            return Ok(path);
        }
    }
    Err(io::Error::new(
        io::ErrorKind::NotFound,
        format!("第 {} 行没有可读图片", candidate.row_id),
    ))
}

fn nonempty(value: Option<&str>) -> Option<&str> {
    value.map(str::trim).filter(|value| !value.is_empty())
}

/// 一行图片的一个候选来源。
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum ImageSource<'a> {
    /// 原位置的原图（绝对路径）。
    External(PathBuf),
    /// 库内副本（相对数据目录根）。
    Stored(&'a str),
}

enum ExternalState {
    Trusted(PathBuf),
    Unverified(PathBuf),
    Unusable,
}

fn external_state(locator: &RowImageLocator) -> ExternalState {
    if locator.original_missing {
        return ExternalState::Unusable;
    }
    let Some(path) = nonempty(locator.image_path.as_deref()).map(PathBuf::from) else {
        return ExternalState::Unusable;
    };
    let Some(metadata) = fs::metadata(&path).ok().filter(|metadata| metadata.is_file()) else {
        return ExternalState::Unusable;
    };
    match (locator.source_size, locator.source_mtime) {
        (Some(size), Some(mtime)) => {
            if i64::try_from(metadata.len()).ok() == Some(size)
                && modified_nanos(&metadata) == Some(mtime)
            {
                ExternalState::Trusted(path)
            } else {
                ExternalState::Unusable
            }
        }
        _ => ExternalState::Unverified(path),
    }
}

/// 按优先级列出候选来源。`originals_only` 为 true 时不含历史缩略图副本
/// （拖出、读元数据等需要完整原件的场景）。库内副本是否存在由调用方检查。
pub(crate) fn image_sources(locator: &RowImageLocator, originals_only: bool) -> Vec<ImageSource<'_>> {
    let stored = nonempty(locator.stored_image_path.as_deref());
    let mut sources = Vec::with_capacity(2);
    let unverified = match external_state(locator) {
        ExternalState::Trusted(path) => {
            sources.push(ImageSource::External(path));
            None
        }
        ExternalState::Unverified(path) => Some(path),
        ExternalState::Unusable => None,
    };
    if locator.stored_image_is_original
        && let Some(relative) = stored
    {
        sources.push(ImageSource::Stored(relative));
    }
    if let Some(path) = unverified {
        sources.push(ImageSource::External(path));
    }
    if !locator.stored_image_is_original
        && !originals_only
        && let Some(relative) = stored
    {
        sources.push(ImageSource::Stored(relative));
    }
    sources
}

/// 第一个存在的候选文件。
pub(crate) fn resolve_image_path(
    directory: &DataDirectory,
    locator: &RowImageLocator,
    originals_only: bool,
) -> Option<PathBuf> {
    image_sources(locator, originals_only)
        .into_iter()
        .map(|source| match source {
            ImageSource::External(path) => path,
            ImageSource::Stored(relative) => directory.root().join(relative),
        })
        .find(|path| path.is_file())
}
