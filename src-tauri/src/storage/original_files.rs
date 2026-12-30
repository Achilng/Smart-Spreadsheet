//! 原图核对：确认库里每张图的原图还在不在、有没有被别的图替换、被移到了哪里。
//!
//! 判断规则：
//! - 原位置上的文件大小和修改时间都和导入时一致，就认为还是那张图；
//!   不一致时再算内容指纹，一致也算（比如只是被别的软件碰了一下修改时间）。
//! - 原位置没有文件或被别的图占了：按导入时记下的文件编号问系统它现在在哪，
//!   找到后内容指纹也一致，才把位置改过去。
//! - 都不行就标记“原图找不到”，并让出原来的位置。
//!
//! 显示、导出都优先用库里自己存的副本，这里的结果只影响删除源文件、
//! 打开所在位置和界面上的标记。

use std::fs;
use std::path::{Path, PathBuf};

use serde::Serialize;

use super::content_hash::sha256_file;
use super::file_id::{locate_file_id, read_file_id};
use super::{DataDirectory, StorageError};
use crate::db::{OriginalFileRecord, OriginalFileUpdate};
use crate::pipeline::parallel;
use crate::pipeline::scan::modified_nanos;

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum OriginalCheck {
    /// 原图已确认。`moved` 表示是按文件编号在新位置找到的。
    Found {
        path: PathBuf,
        size: Option<i64>,
        mtime: Option<i64>,
        /// 新读到的文件编号；None 表示沿用记录里的。
        file_id: Option<String>,
        moved: bool,
    },
    /// 原位置还是同一个文件（文件编号没变），但内容被改过（比如别的软件改了元数据，
    /// 或者生成工具每次都覆盖写同一个文件名）。原来那张图已不在这个文件里，
    /// 但这个文件仍属于这条记录：不标记、不让出位置，显示和删除都不用它。
    Changed,
    Missing,
}

impl OriginalCheck {
    pub(crate) fn found_path(&self) -> Option<&Path> {
        match self {
            Self::Found { path, .. } => Some(path),
            Self::Changed | Self::Missing => None,
        }
    }

    /// 这个位置上的文件是否仍属于这条记录（原图在原位，或原地被改过）。
    pub(crate) fn still_at_recorded_path(&self) -> bool {
        matches!(self, Self::Found { moved: false, .. } | Self::Changed)
    }

    pub(crate) fn into_update(self, row_id: i64) -> Option<OriginalFileUpdate> {
        Some(match self {
            Self::Found {
                path,
                size,
                mtime,
                file_id,
                ..
            } => OriginalFileUpdate::Found {
                row_id,
                path: path.to_string_lossy().into_owned(),
                size,
                mtime,
                file_id,
            },
            Self::Missing => OriginalFileUpdate::Missing { row_id },
            Self::Changed => return None,
        })
    }
}

/// 核对一行的原图。`strict` 为 true 时即使大小和修改时间一致也要核对内容指纹
/// （删除源文件前用）。
pub(crate) fn check_original(record: &OriginalFileRecord, strict: bool) -> OriginalCheck {
    let recorded = record
        .image_path
        .as_deref()
        .map(str::trim)
        .filter(|path| !path.is_empty())
        .map(PathBuf::from);

    if let Some(path) = &recorded
        && let Ok(metadata) = fs::metadata(path)
        && metadata.is_file()
    {
        let size = i64::try_from(metadata.len()).ok();
        let mtime = modified_nanos(&metadata);
        let same_stat = record.source_size.is_some()
            && record.source_mtime.is_some()
            && size == record.source_size
            && mtime == record.source_mtime;
        let same_content = if same_stat && !strict {
            true
        } else {
            match &record.content_hash {
                Some(hash) => sha256_file(path).is_ok_and(|actual| &actual == hash),
                // 没有指纹可比时只能信大小和修改时间。
                None => same_stat,
            }
        };
        if same_content {
            let file_id = if record.source_file_id.is_none() || !same_stat {
                read_file_id(path)
            } else {
                None
            };
            return OriginalCheck::Found {
                path: path.clone(),
                size,
                mtime,
                file_id,
                moved: false,
            };
        }
        if record.source_file_id.is_some() && read_file_id(path) == record.source_file_id {
            return OriginalCheck::Changed;
        }
    }

    if let (Some(file_id), Some(hash)) = (&record.source_file_id, &record.content_hash)
        && let Some(found) = locate_file_id(file_id)
        && !recorded.as_ref().is_some_and(|path| same_path(path, &found))
        && sha256_file(&found).is_ok_and(|actual| &actual == hash)
    {
        let metadata = fs::metadata(&found).ok();
        return OriginalCheck::Found {
            size: metadata
                .as_ref()
                .and_then(|metadata| i64::try_from(metadata.len()).ok()),
            mtime: metadata.as_ref().and_then(modified_nanos),
            path: found,
            file_id: Some(file_id.clone()),
            moved: true,
        };
    }
    OriginalCheck::Missing
}

fn same_path(left: &Path, right: &Path) -> bool {
    let normalize = |path: &Path| {
        path.to_string_lossy()
            .trim()
            .replace('/', "\\")
            .to_lowercase()
    };
    normalize(left) == normalize(right)
}

/// 核对结果是否需要写库：没有任何变化的行跳过，避免启动时大量无效写入。
fn needs_update(record: &OriginalFileRecord, check: &OriginalCheck) -> bool {
    match check {
        OriginalCheck::Found {
            size,
            mtime,
            file_id,
            moved,
            ..
        } => {
            *moved
                || record.original_missing
                || file_id.is_some()
                || *size != record.source_size
                || *mtime != record.source_mtime
        }
        OriginalCheck::Changed => false,
        OriginalCheck::Missing => true,
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OriginalFilesProgress {
    pub processed: usize,
    pub total: usize,
    /// 按文件编号在新位置找回的张数。
    pub relinked: usize,
    /// 之前标记找不到、这次又在原位置找到的张数。
    pub recovered: usize,
    /// 这次新发现找不到的张数。
    pub newly_missing: usize,
    /// 核对完后全库原图找不到的张数。
    pub missing: usize,
}

impl DataDirectory {
    /// 启动后在后台核对全库原图。只看文件大小和修改时间，变化了才算指纹，
    /// 平时只是逐个查看文件信息，很快。
    pub fn verify_original_files(
        &self,
        progress: impl Fn(OriginalFilesProgress),
    ) -> Result<OriginalFilesProgress, StorageError> {
        let mut database = self.open_database()?;
        let records = database.original_file_records()?;
        let total = records.len();
        let mut outcome = OriginalFilesProgress {
            total,
            ..OriginalFilesProgress::default()
        };
        if total == 0 {
            return Ok(outcome);
        }
        progress(outcome);
        let step = (total / 200).max(1);
        let checks = parallel::parallel_map(
            records,
            parallel::worker_count(total).min(8),
            |_, record| {
                let check = check_original(&record, false);
                needs_update(&record, &check).then_some((
                    record.row_id,
                    record.original_missing,
                    check,
                ))
            },
            |completed| {
                if completed % step == 0 || completed == total {
                    progress(OriginalFilesProgress {
                        processed: completed,
                        total,
                        ..OriginalFilesProgress::default()
                    });
                }
            },
        );

        let mut updates = Vec::new();
        for (row_id, was_missing, check) in checks.into_iter().flatten() {
            match &check {
                OriginalCheck::Found { moved: true, .. } => outcome.relinked += 1,
                OriginalCheck::Found { .. } if was_missing => outcome.recovered += 1,
                OriginalCheck::Missing if !was_missing => outcome.newly_missing += 1,
                _ => {}
            }
            updates.extend(check.into_update(row_id));
        }
        database.apply_original_file_updates(&updates)?;
        outcome.processed = total;
        outcome.missing = database.original_missing_count()?;
        Ok(outcome)
    }

    /// 核对指定行并写回结果（打开所在位置等单张场景）。返回每行结果和写库改动的行数。
    pub(crate) fn verify_original_rows(
        &self,
        row_ids: &[i64],
        strict: bool,
    ) -> Result<(Vec<(i64, OriginalCheck)>, usize), StorageError> {
        let mut database = self.open_database()?;
        let records = database.original_file_records_for_rows(row_ids)?;
        let mut results = Vec::with_capacity(records.len());
        let mut updates = Vec::new();
        for record in records {
            let check = check_original(&record, strict);
            if needs_update(&record, &check) {
                updates.extend(check.clone().into_update(record.row_id));
            }
            results.push((record.row_id, check));
        }
        let changed = database.apply_original_file_updates(&updates)?;
        Ok((results, changed))
    }
}
