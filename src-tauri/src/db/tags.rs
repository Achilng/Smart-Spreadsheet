use std::borrow::Cow;
use std::collections::HashSet;

use rusqlite::{OptionalExtension, Transaction, TransactionBehavior, params};
use serde::{Deserialize, Serialize};
use thiserror::Error;

use super::query::{DedupeMode, FILTERED_ROWS_TABLE, RowQuery, TagMatchMode, populate_filtered_rows};
use super::LibraryFilter;
use super::{Database, DatabaseError};

pub(super) const TARGET_ROWS_TABLE: &str = "temp.tag_target_rows";

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum RowSelection {
    Explicit {
        row_ids: Vec<i64>,
    },
    Filtered {
        tags: Vec<String>,
        tag_mode: TagMatchMode,
        dedupe: DedupeMode,
        #[serde(default)]
        single_artist_only: bool,
        #[serde(default)]
        artist_filter: String,
        #[serde(default)]
        has_vibe: bool,
        #[serde(default)]
        untagged_only: bool,
        #[serde(default)]
        filters: Vec<LibraryFilter>,
        #[serde(default)]
        search: String,
        excluded_row_ids: Vec<i64>,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TagMutationResult {
    pub affected_rows: u64,
    pub normalized_tags: Vec<String>,
    pub associations_changed: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TagSelectionSummary {
    pub name: String,
    pub selected_rows: u64,
}

#[derive(Debug, Error)]
pub enum TagMutationError {
    #[error("数据库操作失败: {0}")]
    Database(#[from] DatabaseError),
    #[error("Tag 操作包含不存在的行 ID: {0:?}")]
    UnknownRows(Vec<i64>),
    #[error("行 ID 必须为正整数: {0}")]
    InvalidRowId(i64),
    #[error("Tag 名称不能为空")]
    EmptyTagName,
    #[error("Tag 不存在: {0:?}")]
    UnknownTags(Vec<String>),
    #[error("已存在同名 Tag「{0}」")]
    DuplicateTagName(String),
}

impl From<rusqlite::Error> for TagMutationError {
    fn from(error: rusqlite::Error) -> Self {
        Self::Database(DatabaseError::Sqlite(error))
    }
}

impl Database {
    pub fn delete_tag(&mut self, name: &str) -> Result<bool, TagMutationError> {
        let name = name.trim();
        if name.is_empty() {
            return Err(TagMutationError::EmptyTagName);
        }
        let deleted = self
            .connection
            .execute(
                "DELETE FROM tags WHERE name = ?1 COLLATE BINARY",
                [name],
            )?;
        Ok(deleted > 0)
    }

    pub fn create_tag(&mut self, name: &str) -> Result<bool, TagMutationError> {
        let Some(name) = normalize_tags(&[name.to_owned()]).into_iter().next() else {
            return Err(TagMutationError::EmptyTagName);
        };
        Ok(self
            .connection
            .execute("INSERT OR IGNORE INTO tags(name) VALUES (?1)", [name])?
            > 0)
    }

    /// 重命名 Tag：只更新 tags.name，row_tags 经 tag_id 自动跟随，
    /// 不触发 touch_row 触发器（改名不应扰乱"最近更新"排序）。
    /// 新名已被其它 Tag 占用时报错；旧名不存在时返回 false。
    pub fn rename_tag(&mut self, old_name: &str, new_name: &str) -> Result<bool, TagMutationError> {
        let old_name = old_name.trim();
        let new_name = new_name.trim();
        if old_name.is_empty() || new_name.is_empty() {
            return Err(TagMutationError::EmptyTagName);
        }
        if old_name == new_name {
            return Ok(false);
        }
        let transaction = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let taken: Option<i64> = transaction
            .query_row(
                "SELECT id FROM tags WHERE name = ?1 COLLATE BINARY",
                [new_name],
                |row| row.get(0),
            )
            .optional()?;
        if taken.is_some() {
            return Err(TagMutationError::DuplicateTagName(new_name.to_owned()));
        }
        let updated = transaction.execute(
            "UPDATE tags SET name = ?2 WHERE name = ?1 COLLATE BINARY",
            params![old_name, new_name],
        )?;
        transaction.commit()?;
        Ok(updated > 0)
    }

    pub fn add_tags_to_rows(
        &mut self,
        row_ids: &[i64],
        tags: &[String],
    ) -> Result<TagMutationResult, TagMutationError> {
        self.add_tags_to_selection(
            &RowSelection::Explicit {
                row_ids: row_ids.to_vec(),
            },
            tags,
        )
    }

    pub fn remove_tags_from_rows(
        &mut self,
        row_ids: &[i64],
        tags: &[String],
    ) -> Result<TagMutationResult, TagMutationError> {
        self.remove_tags_from_selection(
            &RowSelection::Explicit {
                row_ids: row_ids.to_vec(),
            },
            tags,
        )
    }

    pub fn add_tags_to_selection(
        &mut self,
        selection: &RowSelection,
        tags: &[String],
    ) -> Result<TagMutationResult, TagMutationError> {
        mutate_tags(&mut self.connection, selection, tags, Mutation::Add)
    }

    pub fn remove_tags_from_selection(
        &mut self,
        selection: &RowSelection,
        tags: &[String],
    ) -> Result<TagMutationResult, TagMutationError> {
        mutate_tags(&mut self.connection, selection, tags, Mutation::Remove)
    }

    pub fn set_tags_for_row(
        &mut self,
        row_id: i64,
        tags: &[String],
    ) -> Result<TagMutationResult, TagMutationError> {
        if row_id <= 0 {
            return Err(TagMutationError::InvalidRowId(row_id));
        }
        let normalized_tags = normalize_tags(tags);
        let transaction = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let row_exists: bool = transaction.query_row(
            "SELECT EXISTS (SELECT 1 FROM rows WHERE id = ?1)",
            [row_id],
            |row| row.get(0),
        )?;
        if !row_exists {
            return Err(TagMutationError::UnknownRows(vec![row_id]));
        }

        let mut desired_ids = Vec::with_capacity(normalized_tags.len());
        let mut unknown_tags = Vec::new();
        for tag in &normalized_tags {
            let tag_id = transaction
                .query_row(
                    "SELECT id FROM tags WHERE name = ?1 COLLATE BINARY",
                    [tag],
                    |row| row.get::<_, i64>(0),
                )
                .optional()?;
            match tag_id {
                Some(tag_id) => desired_ids.push(tag_id),
                None => unknown_tags.push(tag.clone()),
            }
        }
        if !unknown_tags.is_empty() {
            return Err(TagMutationError::UnknownTags(unknown_tags));
        }

        let desired = desired_ids.iter().copied().collect::<HashSet<_>>();
        let existing = {
            let mut statement = transaction
                .prepare("SELECT tag_id FROM row_tags WHERE row_id = ?1 ORDER BY tag_id")?;
            statement
                .query_map([row_id], |row| row.get::<_, i64>(0))?
                .collect::<Result<HashSet<_>, _>>()?
        };
        let mut associations_changed = 0;
        for tag_id in existing.difference(&desired) {
            associations_changed += transaction.execute(
                "DELETE FROM row_tags WHERE row_id = ?1 AND tag_id = ?2",
                params![row_id, tag_id],
            )?;
        }
        for tag_id in desired.difference(&existing) {
            associations_changed += transaction.execute(
                "INSERT INTO row_tags(row_id, tag_id) VALUES (?1, ?2)",
                params![row_id, tag_id],
            )?;
        }
        transaction.commit()?;

        Ok(TagMutationResult {
            affected_rows: 1,
            normalized_tags,
            associations_changed,
        })
    }

    fn with_selection_rows<T>(
        &mut self,
        selection: &RowSelection,
        read: impl FnOnce(&Transaction<'_>, &str, Option<u64>) -> Result<T, TagMutationError>,
    ) -> Result<T, TagMutationError> {
        let transaction = self.connection.transaction()?;
        let current = match self.query_cache.as_mut() {
            Some(cache) if cache.is_current(&transaction)? => Some(cache),
            _ => None,
        };
        let cached = current.as_deref().and_then(|cache| cache.count_for(selection_query(selection)?));
        let table = if cached.is_some() {
            FILTERED_ROWS_TABLE
        } else {
            create_selection_rows(&transaction, selection)?;
            TARGET_ROWS_TABLE
        };
        let result = read(&transaction, table, cached)?;
        if cached.is_none() {
            drop_selection_tables(&transaction)?;
        }
        // 筛选可能补写主库搜索表。只认可临时表写入，且必须在事务成功后更新计数。
        let temp_only = current.filter(|_| {
            cached.is_none() && matches!(
                transaction.transaction_state(Some(rusqlite::MAIN_DB)),
                Ok(rusqlite::TransactionState::Read)
            )
        });
        transaction.commit()?;
        if let Some(cache) = temp_only {
            cache.acknowledge_temp_writes(&self.connection);
        }
        Ok(result)
    }

    pub fn count_selected_rows(
        &mut self,
        selection: &RowSelection,
    ) -> Result<u64, TagMutationError> {
        self.with_selection_rows(selection, |transaction, _, cached| {
            cached.map_or_else(|| target_row_count(transaction), Ok)
        })
    }

    pub fn selected_row_ids(
        &mut self,
        selection: &RowSelection,
    ) -> Result<Vec<i64>, TagMutationError> {
        self.with_selection_rows(selection, |transaction, table, _| {
            let mut statement = transaction.prepare(&format!("SELECT id FROM {table} ORDER BY id"))?;
            Ok(statement
                .query_map([], |row| row.get::<_, i64>(0))?
                .collect::<Result<Vec<_>, _>>()?)
        })
    }

    pub fn list_selection_tags(
        &mut self,
        selection: &RowSelection,
    ) -> Result<Vec<TagSelectionSummary>, TagMutationError> {
        let summaries = self.with_selection_rows(selection, |transaction, table, cached| {
            let selected = cached.map_or_else(|| target_row_count(transaction), Ok)?;
            let probe_by_row = selected <= u64::from(super::MAX_PAGE_SIZE)
                || transaction.query_row(
                    "SELECT (SELECT COUNT(*) FROM rows) >= ?1 * 4
                        AND EXISTS (SELECT 1 FROM row_tags LIMIT 1 OFFSET ?1)",
                    [i64::try_from(selected).map_err(|_| DatabaseError::CountOverflow)?],
                    |row| row.get::<_, bool>(0),
                )?;
            let join = if probe_by_row { "CROSS JOIN" } else { "JOIN" };
            let mut statement = transaction.prepare(&format!(
                "SELECT tags.name, COALESCE(matches.selected_rows, 0)
                 FROM tags
                 LEFT JOIN (
                     SELECT row_tags.tag_id, COUNT(*) AS selected_rows
                     FROM {table} AS target
                     {join} row_tags ON row_tags.row_id = target.id
                     GROUP BY row_tags.tag_id
                 ) AS matches ON matches.tag_id = tags.id
                 ORDER BY tags.name COLLATE BINARY"
            ))?;
            Ok(statement
                .query_map([], |row| {
                    Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?))
                })?
                .collect::<Result<Vec<_>, _>>()?)
        })?;
        summaries
            .into_iter()
            .map(|(name, selected_rows)| {
                Ok(TagSelectionSummary {
                    name,
                    selected_rows: u64::try_from(selected_rows).map_err(|_| {
                        TagMutationError::Database(DatabaseError::CountOverflow)
                    })?,
                })
            })
            .collect()
    }
}

#[derive(Debug, Clone, Copy)]
enum Mutation {
    Add,
    Remove,
}

fn mutate_tags(
    connection: &mut rusqlite::Connection,
    selection: &RowSelection,
    tags: &[String],
    mutation: Mutation,
) -> Result<TagMutationResult, TagMutationError> {
    let normalized_tags = normalize_tags(tags);
    let transaction = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
    create_selection_rows(&transaction, selection)?;
    let affected_rows = target_row_count(&transaction)?;
    let associations_changed = if affected_rows == 0 || normalized_tags.is_empty() {
        0
    } else {
        match mutation {
            Mutation::Add => add_tags(&transaction, &normalized_tags)?,
            Mutation::Remove => remove_tags(&transaction, &normalized_tags)?,
        }
    };
    drop_selection_tables(&transaction)?;
    transaction.commit()?;

    Ok(TagMutationResult {
        affected_rows,
        normalized_tags,
        associations_changed,
    })
}

fn selection_query(selection: &RowSelection) -> Option<RowQuery> {
    let RowSelection::Filtered {
        tags, tag_mode, dedupe, single_artist_only, artist_filter, has_vibe,
        untagged_only, filters, search, excluded_row_ids,
    } = selection else {
        return None;
    };
    if !excluded_row_ids.is_empty() {
        return None;
    }
    Some(RowQuery {
        offset: 0,
        limit: 0,
        tags: tags.clone(),
        tag_mode: *tag_mode,
        dedupe: *dedupe,
        single_artist_only: *single_artist_only,
        artist_filter: artist_filter.clone(),
        has_vibe: *has_vibe,
        untagged_only: *untagged_only,
        filters: filters.clone(),
        group_view: false,
        hide_grouped: false,
        search: search.clone(),
    })
}

fn sorted_row_ids(row_ids: &[i64]) -> Result<Cow<'_, [i64]>, TagMutationError> {
    if let Some(&id) = row_ids.iter().find(|&&id| id <= 0) {
        return Err(TagMutationError::InvalidRowId(id));
    }
    if row_ids.is_sorted_by(|a, b| a < b) {
        return Ok(Cow::Borrowed(row_ids));
    }
    let mut normalized = row_ids.to_vec();
    normalized.sort_unstable();
    normalized.dedup();
    Ok(Cow::Owned(normalized))
}

pub(super) fn normalize_tags(tags: &[String]) -> Vec<String> {
    let mut seen = HashSet::with_capacity(tags.len());
    let mut normalized = Vec::with_capacity(tags.len());
    for tag in tags {
        let tag = tag.trim();
        if !tag.is_empty() && seen.insert(tag.to_owned()) {
            normalized.push(tag.to_owned());
        }
    }
    normalized
}

fn reset_selection_table(transaction: &Transaction<'_>) -> rusqlite::Result<()> {
    transaction.execute_batch(&format!(
        "DROP TABLE IF EXISTS {TARGET_ROWS_TABLE};
         CREATE TEMP TABLE {TARGET_ROWS_TABLE} (
             id INTEGER PRIMARY KEY
         ) STRICT, WITHOUT ROWID;"
    ))
}

pub(super) fn create_explicit_selection_rows(
    transaction: &Transaction<'_>,
    row_ids: &[i64],
) -> Result<(), TagMutationError> {
    reset_selection_table(transaction)?;
    let row_ids = sorted_row_ids(row_ids)?;
    insert_row_ids(transaction, &row_ids)?;
    let unknown_rows = find_unknown_rows(transaction, &row_ids)?;
    if !unknown_rows.is_empty() {
        return Err(TagMutationError::UnknownRows(unknown_rows));
    }
    Ok(())
}

pub(super) fn create_selection_rows(
    transaction: &Transaction<'_>,
    selection: &RowSelection,
) -> Result<(), TagMutationError> {
    match selection {
        RowSelection::Explicit { row_ids } => {
            create_explicit_selection_rows(transaction, row_ids)?;
        }
        RowSelection::Filtered {
            tags,
            tag_mode,
            dedupe,
            single_artist_only,
            artist_filter,
            has_vibe,
            untagged_only,
            filters,
            search,
            excluded_row_ids,
        } => {
            reset_selection_table(transaction)?;
            let tags = normalize_tags(tags);
            let excluded_row_ids = sorted_row_ids(excluded_row_ids)?;
            populate_filtered_rows(
                transaction,
                TARGET_ROWS_TABLE,
                &tags,
                *tag_mode,
                *dedupe,
                *single_artist_only,
                artist_filter,
                *has_vibe,
                *untagged_only,
                filters,
                false,
                false,
                search,
                None,
            )?;
            if !excluded_row_ids.is_empty() {
                let mut delete = transaction
                    .prepare(&format!("DELETE FROM {TARGET_ROWS_TABLE} WHERE id = ?1"))?;
                for row_id in excluded_row_ids.iter() {
                    delete.execute([row_id])?;
                }
            }
        }
    }
    Ok(())
}

fn insert_row_ids(transaction: &Transaction<'_>, row_ids: &[i64]) -> Result<(), rusqlite::Error> {
    const BATCH: usize = 128;
    let mut chunks = row_ids.chunks_exact(BATCH);
    if row_ids.len() >= BATCH {
        let values = ["(?)"; BATCH].join(",");
        let mut insert = transaction.prepare(&format!(
            "INSERT INTO {TARGET_ROWS_TABLE}(id) VALUES {values}"
        ))?;
        for ids in chunks.by_ref() {
            insert.execute(rusqlite::params_from_iter(ids))?;
        }
    }
    if !chunks.remainder().is_empty() {
        let mut insert =
            transaction.prepare(&format!("INSERT INTO {TARGET_ROWS_TABLE}(id) VALUES (?1)"))?;
        for row_id in chunks.remainder() {
            insert.execute([row_id])?;
        }
    }
    Ok(())
}

fn find_unknown_rows(
    transaction: &Transaction<'_>,
    row_ids: &[i64],
) -> Result<Vec<i64>, rusqlite::Error> {
    if row_ids.len() >= 4_096 {
        let total: i64 =
            transaction.query_row("SELECT COUNT(*) FROM rows", [], |row| row.get(0))?;
        // 两边的编号都唯一。选区连续且数量和两端都相同，就没有缺失的图片。
        let first = row_ids[0];
        let last = row_ids[row_ids.len() - 1];
        if total == row_ids.len() as i64
            && last - first == total - 1
            && transaction.query_row(
                "SELECT (SELECT MIN(id) FROM rows) = ?1 AND (SELECT MAX(id) FROM rows) = ?2",
                [first, last],
                |row| row.get::<_, bool>(0),
            )?
        {
            return Ok(Vec::new());
        }
        let pages: i64 = transaction.query_row("PRAGMA main.page_count", [], |row| row.get(0))?;
        let scan_threshold = if pages >= total {
            total / 32
        } else {
            total / 4
        };
        if row_ids.len() as i64 >= scan_threshold {
            return find_unknown_rows_by_scan(transaction, row_ids);
        }
    }
    let mut statement = transaction.prepare(&format!(
        "SELECT target.id
         FROM {TARGET_ROWS_TABLE} AS target
         LEFT JOIN rows ON rows.id = target.id
         WHERE rows.id IS NULL
         ORDER BY target.id"
    ))?;
    statement
        .query_map([], |row| row.get(0))?
        .collect::<Result<Vec<_>, _>>()
}

fn find_unknown_rows_by_scan(
    transaction: &Transaction<'_>,
    sorted_ids: &[i64],
) -> Result<Vec<i64>, rusqlite::Error> {
    let mut missing = vec![true; sorted_ids.len()];
    let mut remaining = sorted_ids.len();
    let mut statement = transaction.prepare("SELECT id FROM rows")?;
    let mut rows = statement.query([])?;
    while let Some(row) = rows.next()? {
        let Ok(index) = sorted_ids.binary_search(&row.get(0)?) else {
            continue;
        };
        missing[index] = false;
        remaining -= 1;
        if remaining == 0 {
            return Ok(Vec::new());
        }
    }
    Ok(sorted_ids
        .iter()
        .zip(missing)
        .filter_map(|(&id, missing)| missing.then_some(id))
        .collect())
}

pub(super) fn target_row_count(transaction: &Transaction<'_>) -> Result<u64, TagMutationError> {
    let count: i64 = transaction.query_row(
        &format!("SELECT COUNT(*) FROM {TARGET_ROWS_TABLE}"),
        [],
        |row| row.get(0),
    )?;
    u64::try_from(count).map_err(|_| TagMutationError::Database(DatabaseError::CountOverflow))
}

pub(super) fn drop_selection_tables(transaction: &Transaction<'_>) -> Result<(), rusqlite::Error> {
    transaction.execute_batch(&format!("DROP TABLE IF EXISTS {TARGET_ROWS_TABLE};"))
}

pub(super) const WRITE_BATCH_SIZE: usize = 1024;

// 大语句会为触发器改过的每个页面保留一份内存日志。同一事务内按选区
// 主键升序分段，限制单条语句的日志，同时保持“最近更新”的 ID 顺序。
pub(super) fn write_selection_batches(
    transaction: &Transaction<'_>,
    sql: &str,
    value: impl rusqlite::ToSql,
) -> rusqlite::Result<usize> {
    let mut boundary = transaction.prepare(&format!(
        "SELECT id FROM {TARGET_ROWS_TABLE} WHERE id >= ?1
         ORDER BY id LIMIT 1 OFFSET {WRITE_BATCH_SIZE}"
    ))?;
    let mut write = transaction.prepare(sql)?;
    let mut first = i64::MIN;
    let mut changed = 0;
    loop {
        let next: Option<i64> = boundary.query_row([first], |row| row.get(0)).optional()?;
        let last = next.map_or(i64::MAX, |id| id - 1);
        changed += write.execute(params![value, first, last])?;
        let Some(id) = next else { return Ok(changed) };
        first = id;
    }
}

pub(super) fn add_tags(transaction: &Transaction<'_>, tags: &[String]) -> Result<usize, rusqlite::Error> {
    let mut changed = 0;
    for tag in tags {
        transaction.execute("INSERT OR IGNORE INTO tags(name) VALUES (?1)", [tag])?;
        let tag_id: i64 = transaction.query_row(
            "SELECT id FROM tags WHERE name = ?1 COLLATE BINARY",
            [tag],
            |row| row.get(0),
        )?;
        changed += write_selection_batches(
            transaction,
            &format!(
                "INSERT OR IGNORE INTO row_tags(row_id, tag_id)
                 SELECT id, ?1 FROM {TARGET_ROWS_TABLE} WHERE id BETWEEN ?2 AND ?3 ORDER BY id"
            ),
            tag_id,
        )?;
    }
    Ok(changed)
}

pub(super) fn remove_tags(transaction: &Transaction<'_>, tags: &[String]) -> Result<usize, rusqlite::Error> {
    let mut changed = 0;
    for tag in tags {
        let tag_id = transaction
            .query_row(
                "SELECT id FROM tags WHERE name = ?1 COLLATE BINARY",
                [tag],
                |row| row.get::<_, i64>(0),
            )
            .optional()?;
        if let Some(tag_id) = tag_id {
            changed += write_selection_batches(
                transaction,
                &format!(
                    "DELETE FROM row_tags WHERE tag_id = ?1
                     AND row_id IN (SELECT id FROM {TARGET_ROWS_TABLE} WHERE id BETWEEN ?2 AND ?3)"
                ),
                tag_id,
            )?;
        }
    }
    Ok(changed)
}

#[cfg(test)]
mod tests {
    use super::super::test_support::database_with_rows;
    use super::*;

    #[test]
    fn batch_add_trims_deduplicates_and_preserves_case() {
        let mut database = database_with_rows(3);

        let result = database
            .add_tags_to_rows(
                &[1, 2, 2],
                &[
                    " Landscape ".into(),
                    "landscape".into(),
                    "Landscape".into(),
                    "   ".into(),
                ],
            )
            .unwrap();

        assert_eq!(result.affected_rows, 2);
        assert_eq!(
            result.normalized_tags,
            vec!["Landscape".to_owned(), "landscape".to_owned()]
        );
        assert_eq!(result.associations_changed, 4);
        assert_eq!(stored_tags(&database), vec!["Landscape", "landscape"]);
        assert_eq!(stored_row_tags(&database), 4);

        let repeated = database
            .add_tags_to_rows(&[1, 2], &["Landscape".into()])
            .unwrap();
        assert_eq!(repeated.associations_changed, 0);
    }

    #[test]
    fn batch_remove_is_case_sensitive_and_keeps_tag_definitions() {
        let mut database = database_with_rows(2);
        database
            .add_tags_to_rows(&[1, 2], &["Landscape".into(), "landscape".into()])
            .unwrap();

        let first = database
            .remove_tags_from_rows(&[1], &["Landscape".into()])
            .unwrap();
        assert_eq!(first.associations_changed, 1);
        assert_eq!(stored_tags(&database), vec!["Landscape", "landscape"]);

        let second = database
            .remove_tags_from_rows(&[2], &["Landscape".into()])
            .unwrap();
        assert_eq!(second.associations_changed, 1);
        assert_eq!(stored_tags(&database), vec!["Landscape", "landscape"]);
        assert_eq!(stored_row_tags(&database), 2);
    }

    #[test]
    fn creates_unassigned_tags_and_sets_a_row_from_existing_definitions() {
        let mut database = database_with_rows(2);
        assert!(database.create_tag(" 苹果 ").unwrap());
        assert!(database.create_tag("香蕉").unwrap());
        assert!(!database.create_tag("苹果").unwrap());

        let first = database
            .set_tags_for_row(1, &["苹果".into(), "香蕉".into()])
            .unwrap();
        assert_eq!(first.associations_changed, 2);
        assert!(row_has_tag(&database, 1, "苹果"));
        assert!(row_has_tag(&database, 1, "香蕉"));

        let second = database.set_tags_for_row(1, &["香蕉".into()]).unwrap();
        assert_eq!(second.associations_changed, 1);
        assert!(!row_has_tag(&database, 1, "苹果"));
        assert!(row_has_tag(&database, 1, "香蕉"));
        assert_eq!(stored_tags(&database), vec!["苹果", "香蕉"]);
    }

    #[test]
    fn renames_tag_and_keeps_associations() {
        let mut database = database_with_rows(2);
        database
            .add_tags_to_rows(&[1, 2], &["old-name".into()])
            .unwrap();

        assert!(database.rename_tag(" old-name ", " new-name ").unwrap());
        assert_eq!(stored_tags(&database), vec!["new-name"]);
        assert!(row_has_tag(&database, 1, "new-name"));
        assert!(row_has_tag(&database, 2, "new-name"));
        assert!(!row_has_tag(&database, 1, "old-name"));
        assert_eq!(stored_row_tags(&database), 2);
    }

    #[test]
    fn rename_is_case_sensitive_and_allows_case_only_change() {
        let mut database = database_with_rows(1);
        database.create_tag("landscape").unwrap();

        assert!(database.rename_tag("landscape", "Landscape").unwrap());
        assert_eq!(stored_tags(&database), vec!["Landscape"]);
    }

    #[test]
    fn rename_rejects_duplicate_target_name() {
        let mut database = database_with_rows(1);
        database.create_tag("a").unwrap();
        database.create_tag("b").unwrap();

        let error = database.rename_tag("a", "b").unwrap_err();
        assert!(matches!(error, TagMutationError::DuplicateTagName(name) if name == "b"));
        assert_eq!(stored_tags(&database), vec!["a", "b"]);
    }

    #[test]
    fn rename_missing_tag_returns_false_and_same_name_is_noop() {
        let mut database = database_with_rows(1);
        database.create_tag("exists").unwrap();

        assert!(!database.rename_tag("missing", "target").unwrap());
        assert!(!database.rename_tag("exists", " exists ").unwrap());
        assert_eq!(stored_tags(&database), vec!["exists"]);
    }

    #[test]
    fn rename_does_not_touch_row_updated_at() {
        let mut database = database_with_rows(1);
        database.add_tags_to_rows(&[1], &["before".into()]).unwrap();
        let stamp = |database: &Database| -> String {
            database
                .connection
                .query_row("SELECT updated_at FROM rows WHERE id = 1", [], |row| row.get(0))
                .unwrap()
        };
        let before = stamp(&database);

        database.rename_tag("before", "after").unwrap();
        assert_eq!(stamp(&database), before);
    }

    #[test]
    fn setting_row_tags_rejects_unknown_definitions_without_changes() {
        let mut database = database_with_rows(1);
        database.create_tag("existing").unwrap();
        database.set_tags_for_row(1, &["existing".into()]).unwrap();

        let error = database
            .set_tags_for_row(1, &["existing".into(), "missing".into()])
            .unwrap_err();

        assert!(matches!(error, TagMutationError::UnknownTags(tags) if tags == vec!["missing"]));
        assert!(row_has_tag(&database, 1, "existing"));
        assert!(!row_has_tag(&database, 1, "missing"));
    }

    #[test]
    fn unknown_row_rolls_back_entire_batch() {
        let mut database = database_with_rows(2);
        database
            .add_tags_to_rows(&[1], &["existing".into()])
            .unwrap();

        let error = database
            .add_tags_to_rows(&[1, 999], &["new".into()])
            .unwrap_err();

        assert!(matches!(error, TagMutationError::UnknownRows(rows) if rows == vec![999]));
        assert_eq!(stored_tags(&database), vec!["existing"]);
        assert_eq!(stored_row_tags(&database), 1);

        let recovered = database
            .add_tags_to_rows(&[2], &["after-rollback".into()])
            .unwrap();
        assert_eq!(recovered.associations_changed, 1);
        assert_eq!(stored_tags(&database), vec!["after-rollback", "existing"]);
    }

    #[test]
    fn supports_ten_thousand_row_batch() {
        let mut database = database_with_rows(10_000);
        let row_ids = (1..=10_000).collect::<Vec<_>>();

        let added = database
            .add_tags_to_rows(&row_ids, &["large-batch".into()])
            .unwrap();
        let removed = database
            .remove_tags_from_rows(&row_ids, &["large-batch".into()])
            .unwrap();

        assert_eq!(added.associations_changed, 10_000);
        assert_eq!(removed.associations_changed, 10_000);
        assert_eq!(stored_tags(&database), vec!["large-batch"]);
    }

    #[test]
    fn filtered_selection_handles_ten_thousand_rows_with_only_exclusions() {
        let mut database = database_with_rows(10_000);
        let selection = RowSelection::Filtered {
            tags: Vec::new(),
            tag_mode: TagMatchMode::And,
            dedupe: DedupeMode::None,
            single_artist_only: false,
            artist_filter: String::new(),
            has_vibe: false,
            untagged_only: false,
            filters: vec![],
            search: String::new(),
            excluded_row_ids: vec![2, 9_999],
        };

        assert_eq!(database.count_selected_rows(&selection).unwrap(), 9_998);
        let result = database
            .add_tags_to_selection(&selection, &["selected".into()])
            .unwrap();

        assert_eq!(result.affected_rows, 9_998);
        assert_eq!(result.associations_changed, 9_998);
        assert!(!row_has_tag(&database, 2, "selected"));
        assert!(!row_has_tag(&database, 9_999, "selected"));
        assert!(row_has_tag(&database, 10_000, "selected"));
    }

    #[test]
    fn filtered_selection_uses_and_mode_and_exclusions() {
        let mut database = database_with_rows(5);
        database
            .add_tags_to_rows(&[1, 2, 3], &["A".into()])
            .unwrap();
        database
            .add_tags_to_rows(&[2, 3, 4], &["B".into()])
            .unwrap();
        let selection = RowSelection::Filtered {
            tags: vec![" A ".into(), "B".into()],
            tag_mode: TagMatchMode::And,
            dedupe: DedupeMode::None,
            single_artist_only: false,
            artist_filter: String::new(),
            has_vibe: false,
            untagged_only: false,
            filters: vec![],
            search: String::new(),
            excluded_row_ids: vec![3],
        };

        let result = database
            .add_tags_to_selection(&selection, &["matched".into()])
            .unwrap();

        assert_eq!(result.affected_rows, 1);
        assert!(row_has_tag(&database, 2, "matched"));
        assert!(!row_has_tag(&database, 3, "matched"));

        let removed = database
            .remove_tags_from_selection(&selection, &["A".into()])
            .unwrap();
        assert_eq!(removed.affected_rows, 1);
        assert_eq!(removed.associations_changed, 1);
        assert!(!row_has_tag(&database, 2, "A"));
        assert!(row_has_tag(&database, 3, "A"));
    }

    #[test]
    fn filtered_selection_uses_only_deduped_representatives() {
        let mut database = database_with_rows(4);
        database
            .connection
            .execute_batch(
                "UPDATE rows SET positive_prompt = CASE id
                     WHEN 1 THEN 'same'
                     WHEN 2 THEN ' same '
                     WHEN 3 THEN ''
                     ELSE 'other'
                 END;",
            )
            .unwrap();
        let selection = RowSelection::Filtered {
            tags: Vec::new(),
            tag_mode: TagMatchMode::And,
            dedupe: DedupeMode::PositivePrompt,
            single_artist_only: false,
            artist_filter: String::new(),
            has_vibe: false,
            untagged_only: false,
            filters: vec![],
            search: String::new(),
            excluded_row_ids: vec![1],
        };

        assert_eq!(database.count_selected_rows(&selection).unwrap(), 2);
        let result = database
            .add_tags_to_selection(&selection, &["visible".into()])
            .unwrap();
        assert_eq!(result.affected_rows, 2);

        let tagged_rows: Vec<i64> = database
            .connection
            .prepare(
                "SELECT row_tags.row_id FROM row_tags
                 JOIN tags ON tags.id = row_tags.tag_id
                 WHERE tags.name = 'visible'
                 ORDER BY row_tags.row_id",
            )
            .unwrap()
            .query_map([], |row| row.get(0))
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap();
        assert_eq!(tagged_rows, vec![3, 4]);
    }

    #[test]
    fn lists_tag_coverage_for_explicit_and_filtered_selections() {
        let mut database = database_with_rows(3);
        database
            .add_tags_to_rows(&[1, 2], &["A".into()])
            .unwrap();
        database
            .add_tags_to_rows(&[2, 3], &["B".into()])
            .unwrap();
        database.create_tag("C").unwrap();

        let explicit = database
            .list_selection_tags(&RowSelection::Explicit {
                row_ids: vec![1, 2, 3],
            })
            .unwrap();
        assert_eq!(
            explicit,
            vec![
                TagSelectionSummary {
                    name: "A".into(),
                    selected_rows: 2,
                },
                TagSelectionSummary {
                    name: "B".into(),
                    selected_rows: 2,
                },
                TagSelectionSummary {
                    name: "C".into(),
                    selected_rows: 0,
                },
            ]
        );

        let filtered = database
            .list_selection_tags(&RowSelection::Filtered {
                tags: vec!["A".into()],
                tag_mode: TagMatchMode::And,
                dedupe: DedupeMode::None,
                single_artist_only: false,
                artist_filter: String::new(),
                has_vibe: false,
                untagged_only: false,
                filters: vec![],
                search: String::new(),
                excluded_row_ids: vec![2],
            })
            .unwrap();
        assert_eq!(filtered[0].selected_rows, 1);
        assert_eq!(filtered[1].selected_rows, 0);
        assert_eq!(filtered[2].selected_rows, 0);
    }

    #[test]
    fn resolves_filtered_selection_to_stable_row_ids() {
        let mut database = database_with_rows(5);
        database
            .add_tags_to_rows(&[1, 2, 3], &["A".into()])
            .unwrap();

        let row_ids = database
            .selected_row_ids(&RowSelection::Filtered {
                tags: vec!["A".into()],
                tag_mode: TagMatchMode::And,
                dedupe: DedupeMode::None,
                single_artist_only: false,
                artist_filter: String::new(),
                has_vibe: false,
                untagged_only: false,
                filters: vec![],
                search: String::new(),
                excluded_row_ids: vec![2],
            })
            .unwrap();

        assert_eq!(row_ids, vec![1, 3]);
    }

    #[test]
    fn filtered_selection_respects_exact_artist_filter() {
        let mut database = database_with_rows(4);
        database
            .connection
            .execute_batch(
                "UPDATE rows SET artists = CASE id
                     WHEN 1 THEN 'artist:a'
                     WHEN 2 THEN ' artist:a '
                     WHEN 3 THEN 'artist:b'
                     ELSE NULL
                 END;",
            )
            .unwrap();

        let row_ids = database
            .selected_row_ids(&RowSelection::Filtered {
                tags: Vec::new(),
                tag_mode: TagMatchMode::And,
                dedupe: DedupeMode::None,
                single_artist_only: false,
                artist_filter: "artist:a".into(),
                has_vibe: false,
                untagged_only: false,
                filters: vec![],
                search: String::new(),
                excluded_row_ids: Vec::new(),
            })
            .unwrap();

        assert_eq!(row_ids, vec![1, 2]);
    }

    #[test]
    fn filtered_selection_respects_structured_filters() {
        let mut database = database_with_rows(4);
        database
            .connection
            .execute(
                "UPDATE rows SET vibe_reference_count = CASE id WHEN 2 THEN 1 ELSE 0 END",
                [],
            )
            .unwrap();

        let row_ids = database
            .selected_row_ids(&RowSelection::Filtered {
                tags: Vec::new(),
                tag_mode: TagMatchMode::And,
                dedupe: DedupeMode::None,
                single_artist_only: false,
                artist_filter: String::new(),
                has_vibe: false,
                untagged_only: false,
                filters: vec![LibraryFilter::Vibe {
                    operator: super::super::FilterVibeOperator::HasAny,
                    comparison: None,
                }],
                search: String::new(),
                excluded_row_ids: Vec::new(),
            })
            .unwrap();

        assert_eq!(row_ids, vec![2]);
    }

    #[test]
    fn empty_filtered_selection_does_not_create_orphan_tag() {
        let mut database = database_with_rows(2);
        let selection = RowSelection::Filtered {
            tags: vec!["missing".into()],
            tag_mode: TagMatchMode::And,
            dedupe: DedupeMode::None,
            single_artist_only: false,
            artist_filter: String::new(),
            has_vibe: false,
            untagged_only: false,
            filters: vec![],
            search: String::new(),
            excluded_row_ids: Vec::new(),
        };

        let result = database
            .add_tags_to_selection(&selection, &["unused".into()])
            .unwrap();

        assert_eq!(result.affected_rows, 0);
        assert_eq!(result.associations_changed, 0);
        assert!(stored_tags(&database).is_empty());
    }

    fn stored_tags(database: &Database) -> Vec<String> {
        let mut statement = database
            .connection
            .prepare("SELECT name FROM tags ORDER BY name COLLATE BINARY")
            .unwrap();
        statement
            .query_map([], |row| row.get(0))
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap()
    }

    fn stored_row_tags(database: &Database) -> u32 {
        database
            .connection
            .query_row("SELECT COUNT(*) FROM row_tags", [], |row| row.get(0))
            .unwrap()
    }

    fn row_has_tag(database: &Database, row_id: i64, tag: &str) -> bool {
        database
            .connection
            .query_row(
                "SELECT EXISTS (
                    SELECT 1
                    FROM row_tags
                    JOIN tags ON tags.id = row_tags.tag_id
                    WHERE row_tags.row_id = ?1
                      AND tags.name = ?2 COLLATE BINARY
                 )",
                params![row_id, tag],
                |row| row.get(0),
            )
            .unwrap()
    }
}
