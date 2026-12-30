use std::time::Duration;

use rusqlite::{Connection, OpenFlags, OptionalExtension};

use super::{Database, DatabaseError};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RowImageLocator {
    pub row_id: i64,
    pub image_path: Option<String>,
    /// 受管副本相对数据目录根的路径。
    pub stored_image_path: Option<String>,
    /// 该受管副本是否为完整原件；历史缩略图副本为 false。
    pub stored_image_is_original: bool,
    /// 导入（或最近一次核对）时原图的大小和修改时间：原位置的文件对不上就不再使用。
    pub source_size: Option<i64>,
    pub source_mtime: Option<i64>,
    /// 原图已确认找不到（被移走或被别的图替换）。
    pub original_missing: bool,
}

/// 读取 RowImageLocator 的列，顺序与 `read_locator` 一致。
pub(crate) const LOCATOR_COLUMNS: &str = "id, image_path, stored_image_path, stored_image_is_original,
     source_size, source_mtime, original_missing";

pub(crate) fn read_locator(row: &rusqlite::Row<'_>) -> rusqlite::Result<RowImageLocator> {
    Ok(RowImageLocator {
        row_id: row.get(0)?,
        image_path: row.get(1)?,
        stored_image_path: row.get(2)?,
        stored_image_is_original: row.get(3)?,
        source_size: row.get(4)?,
        source_mtime: row.get(5)?,
        original_missing: row.get(6)?,
    })
}

/// 仅供筛选期间定位图片。跳过常规数据库初始化，避免迁移、回填或改动日志模式。
#[derive(Debug)]
pub(crate) struct ImageReader(Connection);

impl ImageReader {
    pub(crate) fn open(path: &str) -> Option<Self> {
        let flags = OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX;
        let connection = Connection::open_with_flags(path, flags).ok()?;
        connection.busy_timeout(Duration::ZERO).ok()?;
        let mode: String = connection.pragma_query_value(None, "journal_mode", |row| row.get(0)).ok()?;
        if !mode.eq_ignore_ascii_case("wal") {
            return None;
        }
        // 只按主键读取少量元数据，不保留普通连接大小的页缓存。
        connection.pragma_update(None, "cache_size", -128).ok()?;
        Some(Self(connection))
    }
}

pub(crate) enum ImageQuery<'a> {
    Main(&'a Database),
    ReadOnly(&'a ImageReader),
}

impl ImageQuery<'_> {
    fn connection(&self) -> &Connection {
        match self {
            Self::Main(database) => &database.connection,
            Self::ReadOnly(reader) => &reader.0,
        }
    }

    pub(crate) fn row_image_locator(&self, row_id: i64) -> Result<RowImageLocator, DatabaseError> {
        self.connection()
            .query_row(
                &format!("SELECT {LOCATOR_COLUMNS} FROM rows WHERE id = ?1"),
                [row_id],
                read_locator,
            )
            .optional()?
            .ok_or(DatabaseError::RowNotFound(row_id))
    }

    pub(crate) fn row_vibe_reference_count(
        &self,
        row_id: i64,
    ) -> Result<Option<u32>, DatabaseError> {
        self.connection()
            .query_row(
                "SELECT vibe_reference_count FROM rows WHERE id = ?1",
                [row_id],
                |row| row.get(0),
            )
            .optional()?
            .ok_or(DatabaseError::RowNotFound(row_id))
    }

    pub(crate) fn row_image_locators(
        &self,
        ids: &[i64],
    ) -> Result<Vec<Option<RowImageLocator>>, DatabaseError> {
        ids.iter()
            .map(|&id| match self.row_image_locator(id) {
                // 副连接出错时整批回到主连接。缺行以及主连接的单项失败保持为空帧。
                Err(error @ DatabaseError::Sqlite(_)) if matches!(self, Self::ReadOnly(_)) => {
                    Err(error)
                }
                result => Ok(result.ok()),
            })
            .collect()
    }
}

impl Database {
    pub fn row_image_locator(&self, row_id: i64) -> Result<RowImageLocator, DatabaseError> {
        ImageQuery::Main(self).row_image_locator(row_id)
    }

    pub fn row_vibe_reference_count(&self, row_id: i64) -> Result<Option<u32>, DatabaseError> {
        ImageQuery::Main(self).row_vibe_reference_count(row_id)
    }

    pub fn missing_vibe_statuses(&self) -> Result<Vec<RowImageLocator>, DatabaseError> {
        let mut statement = self.connection.prepare(&format!(
            "SELECT {LOCATOR_COLUMNS}
             FROM rows
             WHERE vibe_reference_count IS NULL
                OR (vibe_reference_count > 0 AND vibe_signature IS NULL)
                OR (vibe_reference_count > 0 AND vibe_details IS NULL)
                OR generation_model IS NULL
             ORDER BY id"
        ))?;
        Ok(statement
            .query_map([], read_locator)?
            .collect::<Result<Vec<_>, _>>()?)
    }

    /// 批量写入 VIBE 状态与作画模型。`count` 为 None 时保留既有数量（文件已
    /// 不可读的签名回填场景），行内无既有数量则记 0；签名为空字符串表示
    /// “已扫描但无法取得”，避免每次启动重复扫描，且不参与聚合。`model`
    /// 仅在行内尚无模型名（NULL）时写入，空字符串同样是“已扫描”标记，
    /// 既有真实模型名不会被覆盖。`details` 为逐项 VIBE 明细 JSON，空字符串
    /// 同样表示“已扫描但读不到”；读不到时既有的真实签名也会保留。
    pub fn update_vibe_statuses(
        &mut self,
        statuses: &[(i64, Option<u32>, Option<String>, String, String)],
    ) -> Result<(), DatabaseError> {
        let transaction = self.connection.transaction()?;
        {
            let mut update = transaction.prepare(
                "UPDATE rows SET
                    vibe_reference_count = COALESCE(?2, vibe_reference_count, 0),
                    vibe_signature = CASE WHEN ?3 = '' AND vibe_signature IS NOT NULL
                                          THEN vibe_signature ELSE ?3 END,
                    generation_model = COALESCE(generation_model, ?4),
                    vibe_details = CASE WHEN ?5 = '' AND vibe_details IS NOT NULL
                                        THEN vibe_details ELSE ?5 END
                 WHERE id = ?1",
            )?;
            for (row_id, count, signature, model, details) in statuses {
                update.execute(rusqlite::params![row_id, count, signature, model, details])?;
            }
        }
        transaction.commit()?;
        self.bump_data_version();
        Ok(())
    }

    /// 画风签名回填候选：全库行的 id 与正向提示词（无提示词行为 None）。
    pub fn all_row_positive_prompts(&self) -> Result<Vec<(i64, Option<String>)>, DatabaseError> {
        self.positive_prompt_batch(i64::MIN, i64::MAX, -1)
    }

    pub(crate) fn style_signature_scope(&self) -> Result<(usize, i64), DatabaseError> {
        let (count, last): (i64, i64) = self.connection.query_row(
            "SELECT (SELECT COUNT(*) FROM rows), COALESCE((SELECT MAX(id) FROM rows), 0)",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )?;
        let total = usize::try_from(count).map_err(|_| DatabaseError::CountOverflow)?;
        Ok((total, last))
    }

    pub(crate) fn positive_prompt_batch(
        &self,
        first: i64,
        last: i64,
        limit: i64,
    ) -> Result<Vec<(i64, Option<String>)>, DatabaseError> {
        let mut statement = self.connection.prepare(
            "SELECT id, positive_prompt FROM rows WHERE id BETWEEN ?1 AND ?2 ORDER BY id LIMIT ?3",
        )?;
        Ok(statement
            .query_map([first, last, limit], |row| Ok((row.get(0)?, row.get(1)?)))?
            .collect::<Result<Vec<_>, _>>()?)
    }

    pub fn row_style_signature(&self, row_id: i64) -> Result<Option<String>, DatabaseError> {
        self.connection
            .query_row(
                "SELECT style_signature FROM rows WHERE id = ?1",
                [row_id],
                |row| row.get(0),
            )
            .optional()?
            .ok_or(DatabaseError::RowNotFound(row_id))
    }

    /// 批量写入画风签名。
    pub fn update_style_signatures(
        &mut self,
        signatures: &[(i64, Option<String>)],
    ) -> Result<(), DatabaseError> {
        self.write_style_signatures(
            "UPDATE rows SET style_signature = ?2 WHERE id = ?1",
            signatures.iter().map(|(id, signature)| (id, signature)),
        )
    }

    pub(crate) fn update_matching_style_signatures(
        &mut self,
        rows: &[(i64, Option<String>, Option<String>)],
    ) -> Result<(), DatabaseError> {
        self.write_style_signatures(
            "UPDATE rows SET style_signature = ?2 WHERE id = ?1 AND positive_prompt IS ?3",
            rows.iter()
                .map(|(id, signature, prompt)| (id, signature, prompt)),
        )
    }

    fn write_style_signatures<P: rusqlite::Params>(
        &mut self,
        sql: &str,
        rows: impl Iterator<Item = P>,
    ) -> Result<(), DatabaseError> {
        let transaction = self.connection.transaction()?;
        {
            let mut update = transaction.prepare(sql)?;
            for row in rows {
                update.execute(row)?;
            }
        }
        transaction.commit()?;
        self.bump_data_version();
        Ok(())
    }

    /// 库内记录的画风签名算法版本；从未回填时为 None。
    pub fn style_signature_version(&self) -> Result<Option<u32>, DatabaseError> {
        Ok(self
            .setting(STYLE_SIGNATURE_VERSION_SETTING)?
            .and_then(|value| value.parse().ok()))
    }

    pub fn set_style_signature_version(&mut self, version: u32) -> Result<(), DatabaseError> {
        self.set_setting(STYLE_SIGNATURE_VERSION_SETTING, &version.to_string())
    }
}

const STYLE_SIGNATURE_VERSION_SETTING: &str = "style_signature_version";

#[cfg(test)]
mod tests {
    use super::super::{NewRow, SourceType};
    use super::*;

    #[test]
    fn returns_path_and_stored_copy_for_one_row() {
        let mut database = Database::open_in_memory().unwrap();
        let row = NewRow {
            source_ordinal: 1,
            identity: r"archive:d:\pack.zip!sample.png".into(),
            image_path: Some(r"D:\Packs\pack.zip > sample.png".into()),
            stored_image_rel: Some("sample.png".into()),
            ..NewRow::default()
        };
        database
            .append_batch(SourceType::Archive, r"D:\Packs\pack.zip", &[row], |_| Ok(()))
            .unwrap();

        assert_eq!(
            database.row_image_locator(1).unwrap(),
            RowImageLocator {
                row_id: 1,
                image_path: Some(r"D:\Packs\pack.zip > sample.png".into()),
                stored_image_path: Some("files/1/sample.png".into()),
                stored_image_is_original: true,
                source_size: None,
                source_mtime: None,
                original_missing: false,
            }
        );
        assert!(matches!(
            database.row_image_locator(2),
            Err(DatabaseError::RowNotFound(2))
        ));
    }
}
