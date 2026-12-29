//! 原图追踪的读写：核对原图是否还在原位、更新被移走的原图位置、标记找不到的原图。
//!
//! 只管文件夹/单 PNG 来源的行。压缩包和历史表格来源没有独立的原文件。

use rusqlite::{OptionalExtension, Transaction, TransactionBehavior, params};

use super::identity::file_identity;
use super::{Database, DatabaseError};

/// 一行的原图信息：核对、找回都只需要这些。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OriginalFileRecord {
    pub row_id: i64,
    pub image_path: Option<String>,
    pub source_size: Option<i64>,
    pub source_mtime: Option<i64>,
    pub source_file_id: Option<String>,
    pub content_hash: Option<String>,
    pub original_missing: bool,
}

/// 核对结果写回数据库。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum OriginalFileUpdate {
    /// 原图已确认（可能在新位置）：记录位置、大小、修改时间和文件编号。
    Found {
        row_id: i64,
        path: String,
        size: Option<i64>,
        mtime: Option<i64>,
        file_id: Option<String>,
    },
    /// 原图找不到：打上标记，并让出原来的位置，
    /// 好让占了这个位置的新图能作为新图导入。
    Missing { row_id: i64 },
}

const RECORD_COLUMNS: &str = "rows.id, rows.image_path, rows.source_size, rows.source_mtime,
     rows.source_file_id, rows.content_hash, rows.original_missing";

const FOLDER_ROWS: &str = "JOIN import_batches AS batches ON batches.id = rows.batch_id
     WHERE batches.source_type = 'folder'";

fn read_record(row: &rusqlite::Row<'_>) -> rusqlite::Result<OriginalFileRecord> {
    Ok(OriginalFileRecord {
        row_id: row.get(0)?,
        image_path: row.get(1)?,
        source_size: row.get(2)?,
        source_mtime: row.get(3)?,
        source_file_id: row.get(4)?,
        content_hash: row.get(5)?,
        original_missing: row.get(6)?,
    })
}

/// 让出位置后用的占位身份键：不会和任何文件路径冲突。
pub(crate) fn detached_identity(row_id: i64) -> String {
    format!("detached:{row_id}")
}

impl Database {
    /// 全库所有文件夹来源的行，供启动时逐行核对。
    pub fn original_file_records(&self) -> Result<Vec<OriginalFileRecord>, DatabaseError> {
        let mut statement = self.connection.prepare(&format!(
            "SELECT {RECORD_COLUMNS} FROM rows {FOLDER_ROWS} ORDER BY rows.id
             LIMIT CASE WHEN EXISTS (
                 SELECT 1 FROM import_batches WHERE source_type = 'folder'
             ) THEN -1 ELSE 0 END"
        ))?;
        Ok(statement
            .query_map([], read_record)?
            .collect::<Result<Vec<_>, _>>()?)
    }

    /// 指定行中文件夹来源的那些。
    pub fn original_file_records_for_rows(
        &self,
        row_ids: &[i64],
    ) -> Result<Vec<OriginalFileRecord>, DatabaseError> {
        let mut statement = self.connection.prepare(&format!(
            "SELECT {RECORD_COLUMNS} FROM rows {FOLDER_ROWS} AND rows.id = ?1"
        ))?;
        let mut records = Vec::new();
        for row_id in row_ids {
            if let Some(record) = statement.query_row([row_id], read_record).optional()? {
                records.push(record);
            }
        }
        Ok(records)
    }

    /// 身份键对应的文件夹来源行（导入时核对“同一位置”的旧记录）。
    pub fn original_file_record_by_identity(
        &self,
        identity: &str,
    ) -> Result<Option<OriginalFileRecord>, DatabaseError> {
        Ok(self
            .connection
            .query_row(
                &format!("SELECT {RECORD_COLUMNS} FROM rows {FOLDER_ROWS} AND rows.identity = ?1"),
                [identity],
                read_record,
            )
            .optional()?)
    }

    /// 内容指纹对应的文件夹来源行；同一内容对应多行时返回全部，由调用方决定。
    pub fn original_file_records_by_content_hash(
        &self,
        content_hash: &str,
    ) -> Result<Vec<OriginalFileRecord>, DatabaseError> {
        let mut statement = self.connection.prepare(&format!(
            "SELECT {RECORD_COLUMNS} FROM rows {FOLDER_ROWS} AND rows.content_hash = ?1
             ORDER BY rows.id"
        ))?;
        Ok(statement
            .query_map([content_hash], read_record)?
            .collect::<Result<Vec<_>, _>>()?)
    }

    pub fn original_missing_count(&self) -> Result<usize, DatabaseError> {
        let count: i64 = self.connection.query_row(
            "SELECT COUNT(*) FROM rows WHERE original_missing = 1",
            [],
            |row| row.get(0),
        )?;
        Ok(usize::try_from(count).unwrap_or(0))
    }

    /// 写回核对结果；返回实际改动的行数。不改 updated_at：这不是用户的编辑。
    pub fn apply_original_file_updates(
        &mut self,
        updates: &[OriginalFileUpdate],
    ) -> Result<usize, DatabaseError> {
        if updates.is_empty() {
            return Ok(0);
        }
        let transaction = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let changed = apply_updates(&transaction, updates)?;
        transaction.commit()?;
        Ok(changed)
    }
}

fn apply_updates(
    transaction: &Transaction<'_>,
    updates: &[OriginalFileUpdate],
) -> Result<usize, DatabaseError> {
    let mut taken = transaction.prepare("SELECT 1 FROM rows WHERE identity = ?1 AND id <> ?2")?;
    let mut found = transaction.prepare(
        "UPDATE rows SET
            identity = ?2,
            image_path = ?3,
            source_size = COALESCE(?4, source_size),
            source_mtime = COALESCE(?5, source_mtime),
            source_file_id = COALESCE(?6, source_file_id),
            original_missing = 0
         WHERE id = ?1
           AND (identity IS NOT ?2 OR image_path IS NOT ?3
                OR source_size IS NOT COALESCE(?4, source_size)
                OR source_mtime IS NOT COALESCE(?5, source_mtime)
                OR source_file_id IS NOT COALESCE(?6, source_file_id)
                OR original_missing <> 0)",
    )?;
    let mut missing = transaction.prepare(
        "UPDATE rows SET identity = ?2, original_missing = 1
         WHERE id = ?1 AND (identity IS NOT ?2 OR original_missing <> 1)",
    )?;
    let mut changed = 0;
    for update in updates {
        let row_id = match update {
            OriginalFileUpdate::Found {
                row_id,
                path,
                size,
                mtime,
                file_id,
            } => {
                let identity = file_identity(path);
                if !taken.exists(params![identity, row_id])? {
                    changed +=
                        found.execute(params![row_id, identity, path, size, mtime, file_id])?;
                    continue;
                }
                row_id
            }
            OriginalFileUpdate::Missing { row_id } => row_id,
        };
        changed += missing.execute(params![row_id, detached_identity(*row_id)])?;
    }
    Ok(changed)
}
