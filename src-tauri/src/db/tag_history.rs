use rusqlite::TransactionBehavior;
use serde::{Deserialize, Serialize};

use super::tags::{
    TARGET_ROWS_TABLE, add_tags, create_explicit_selection_rows, create_selection_rows,
    drop_selection_tables, normalize_tags, remove_tags, target_row_count,
};
use super::{Database, RowSelection, TagMutationError};

/// Only associations that actually changed belong to this operation's history.
/// Grouping IDs by tag avoids repeating names or unrelated row text in IPC/history.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TagAssociationChange {
    pub tag: String,
    pub row_ids: Vec<i64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TagChanges {
    pub added: Vec<TagAssociationChange>,
    pub removed: Vec<TagAssociationChange>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TagEditResult {
    pub affected_rows: u64,
    pub changes: TagChanges,
}

fn missing_tag_query(selected: u64, first: i64, last: i64) -> String {
    // 让 SQLite 按编号合并两份有序清单。选区过于分散时，扫描中间的关联反而更慢。
    if selected >= 4096 && first.abs_diff(last) < selected.saturating_mul(4) {
        return format!(
            "SELECT id FROM {TARGET_ROWS_TABLE}
             EXCEPT SELECT row_id FROM row_tags
             WHERE tag_id = (SELECT id FROM tags WHERE name = ?1 COLLATE BINARY)
               AND row_id BETWEEN {first} AND {last} ORDER BY 1"
        );
    }
    format!(
        "SELECT target.id FROM {TARGET_ROWS_TABLE} AS target
         LEFT JOIN row_tags t ON t.row_id = target.id
           AND t.tag_id = (SELECT id FROM tags WHERE name = ?1 COLLATE BINARY)
         WHERE t.row_id IS NULL ORDER BY target.id"
    )
}

fn existing_tag_query(selected: u64, first: i64, last: i64) -> String {
    let row_filter = if first.abs_diff(last) == selected - 1 {
        format!("BETWEEN {first} AND {last}")
    } else if selected <= 512 {
        format!("IN (SELECT id FROM {TARGET_ROWS_TABLE})")
    } else {
        return format!(
            "SELECT row_tags.row_id FROM row_tags
             JOIN tags ON tags.id = row_tags.tag_id
             JOIN {TARGET_ROWS_TABLE} AS target ON target.id = row_tags.row_id
             WHERE tags.name = ?1 COLLATE BINARY ORDER BY row_tags.row_id"
        );
    };
    format!(
        "SELECT row_id FROM row_tags
         WHERE tag_id = (SELECT id FROM tags WHERE name = ?1 COLLATE BINARY)
           AND row_id {row_filter} ORDER BY row_id"
    )
}

impl Database {
    /// Freeze the selection, capture the delta and apply both directions atomically.
    pub fn edit_selection_tags(
        &mut self,
        selection: &RowSelection,
        add: &[String],
        remove: &[String],
    ) -> Result<TagEditResult, TagMutationError> {
        let remove = normalize_tags(remove);
        let add: Vec<_> = normalize_tags(add)
            .into_iter()
            .filter(|tag| !remove.contains(tag))
            .collect();
        // 让事务先提交或回滚，再等正在进行的读盘结束。
        #[cfg(windows)]
        let reader = std::cell::OnceCell::new();
        let transaction = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        create_selection_rows(&transaction, selection)?;
        let affected_rows = target_row_count(&transaction)?;
        #[cfg(windows)]
        let prepare_write = |changed: usize| {
            let changed = changed as u64;
            // 按实际变动量限制预读，每张最多摊 12 KiB。多标签共用一次判断。
            if changed >= 65_536 && changed * 4 >= affected_rows * 3 {
                reader.get_or_init(|| {
                    super::read_ahead::ReadAhead::start_bounded(&transaction, changed * 12 * 1024)
                });
            }
        };
        let mut changes = TagChanges::default();
        if affected_rows > 0 && (!add.is_empty() || !remove.is_empty()) {
            let (first, last): (i64, i64) = transaction.query_row(
                &format!(
                    "SELECT (SELECT MIN(id) FROM {TARGET_ROWS_TABLE}),
                            (SELECT MAX(id) FROM {TARGET_ROWS_TABLE})"
                ),
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )?;
            if !add.is_empty() {
                let mut statement =
                    transaction.prepare(&missing_tag_query(affected_rows, first, last))?;
                for tag in add {
                    let row_ids = statement
                        .query_map([&tag], |row| row.get(0))?
                        .collect::<Result<Vec<i64>, _>>()?;
                    if !row_ids.is_empty() {
                        #[cfg(windows)]
                        prepare_write(row_ids.len());
                        add_tags(&transaction, std::slice::from_ref(&tag))?;
                        changes.added.push(TagAssociationChange { tag, row_ids });
                    }
                }
            }
            if !remove.is_empty() {
                let mut statement =
                    transaction.prepare(&existing_tag_query(affected_rows, first, last))?;
                for tag in remove {
                    let row_ids = statement
                        .query_map([&tag], |row| row.get(0))?
                        .collect::<Result<Vec<i64>, _>>()?;
                    if !row_ids.is_empty() {
                        #[cfg(windows)]
                        prepare_write(row_ids.len());
                        remove_tags(&transaction, std::slice::from_ref(&tag))?;
                        changes.removed.push(TagAssociationChange { tag, row_ids });
                    }
                }
            }
        }
        drop_selection_tables(&transaction)?;
        transaction.commit()?;
        Ok(TagEditResult {
            affected_rows,
            changes,
        })
    }

    /// Undo/redo only the recorded associations; unrelated tags/text/groups survive.
    /// Missing rows or any write failure roll back the entire history operation.
    pub fn apply_tag_changes(
        &mut self,
        changes: &TagChanges,
        reverse: bool,
    ) -> Result<usize, TagMutationError> {
        let transaction = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let (remove, add) = if reverse {
            (&changes.added, &changes.removed)
        } else {
            (&changes.removed, &changes.added)
        };
        let mut changed = 0;
        for (items, adding) in [(remove, false), (add, true)] {
            for change in items {
                let tag = change.tag.trim();
                if tag.is_empty() {
                    return Err(TagMutationError::EmptyTagName);
                }
                if change.row_ids.is_empty() {
                    continue;
                }
                create_explicit_selection_rows(&transaction, &change.row_ids)?;
                let tags = [tag.to_owned()];
                changed += if adding {
                    add_tags(&transaction, &tags)?
                } else {
                    remove_tags(&transaction, &tags)?
                };
            }
        }
        drop_selection_tables(&transaction)?;
        transaction.commit()?;
        Ok(changed)
    }
}
