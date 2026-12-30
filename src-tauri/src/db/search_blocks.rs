use std::fmt::Write;

use lz4_flex::block::{compress, decompress_into};
use rusqlite::{Connection, Result, Row, Rows, params, params_from_iter, types::Value};

use super::search::{SEARCH_COLUMNS, append_normalized};

// 块号随缓存格式固定。按 256 个连续编号分块，单次编辑只需重读对应范围。
const SHIFT: u32 = 8;
const MIN_ROWS: i64 = 4096;
const MAX_BYTES: usize = 2 * 1024 * 1024;
const MAX_ROW_ID_BYTES: usize = 20;
const SOURCE: &str =
    "SELECT id, image_path, positive_prompt, character_prompt, negative_prompt, note, artists
     FROM main.rows";

pub(super) fn exists(connection: &Connection) -> Result<bool> {
    connection.query_row(
        "SELECT EXISTS(SELECT 1 FROM main.sqlite_schema WHERE type='table' AND name='row_search_blocks_v1')",
        [],
        |row| row.get(0),
    )
}

pub(super) fn prepare(connection: &Connection) -> Result<bool> {
    // 已有逐行搜索表的图库继续复用，不要求重新建表或迁移。
    let initial = !exists(connection)?;
    if initial {
        let create: bool = connection.query_row(
            "SELECT NOT EXISTS(SELECT 1 FROM main.sqlite_schema WHERE type='table' AND name='row_search_v1')
                AND EXISTS(SELECT 1 FROM main.rows LIMIT 1 OFFSET ?1)",
            [MIN_ROWS - 1],
            |row| row.get(0),
        )?;
        if !create {
            return Ok(false);
        }
        let invalidate = |side| {
            format!(
                "INSERT INTO row_search_blocks_v1(bucket) VALUES ({side}.id >> {SHIFT})
                 ON CONFLICT(bucket) DO UPDATE SET body = NULL WHERE body IS NOT NULL;"
            )
        };
        let old = invalidate("OLD");
        let new = invalidate("NEW");
        connection.execute_batch(&format!(
            "CREATE TABLE main.row_search_blocks_v1(bucket INTEGER PRIMARY KEY, body BLOB) STRICT;
             CREATE INDEX row_search_blocks_pending_v1 ON row_search_blocks_v1(bucket) WHERE body IS NULL;
             CREATE TRIGGER row_search_blocks_update_v1
             AFTER UPDATE OF id, image_path, positive_prompt, character_prompt, negative_prompt, note, artists ON main.rows
             WHEN OLD.id IS NOT NEW.id OR OLD.image_path IS NOT NEW.image_path
               OR OLD.positive_prompt IS NOT NEW.positive_prompt
               OR OLD.character_prompt IS NOT NEW.character_prompt
               OR OLD.negative_prompt IS NOT NEW.negative_prompt
               OR OLD.note IS NOT NEW.note OR OLD.artists IS NOT NEW.artists
             BEGIN {old} {new} END;
             CREATE TRIGGER row_search_blocks_delete_v1 AFTER DELETE ON main.rows BEGIN {old} END;
             CREATE TRIGGER row_search_blocks_insert_v1 AFTER INSERT ON main.rows BEGIN {new} END;
             INSERT INTO row_search_blocks_v1(bucket) SELECT DISTINCT id >> {SHIFT} FROM main.rows;"
        ))?;
    }
    #[cfg(windows)]
    let _read_ahead = if initial {
        super::read_ahead::ReadAhead::start(connection)
    } else {
        None
    };
    let mut source =
        connection.prepare(&format!("{SOURCE} WHERE id BETWEEN ?1 AND ?2 ORDER BY id"))?;
    let mut pending = connection.prepare(
        "SELECT bucket FROM main.row_search_blocks_v1 INDEXED BY row_search_blocks_pending_v1
            WHERE body IS NULL ORDER BY bucket LIMIT 256",
    )?;
    let mut save =
        connection.prepare("UPDATE main.row_search_blocks_v1 SET body=?2 WHERE bucket=?1")?;
    let mut text = String::new();
    loop {
        let buckets = pending
            .query_map([], |row| row.get::<_, i64>(0))?
            .collect::<Result<Vec<_>>>()?;
        if buckets.is_empty() {
            return Ok(true);
        }
        for bucket in buckets {
            text.clear();
            text.reserve_exact(MAX_BYTES);
            let mut source_rows = source.query(bounds(bucket))?;
            let mut oversized = false;
            while let Some(row) = source_rows.next()? {
                if text.len() + MAX_ROW_ID_BYTES + 1 > MAX_BYTES {
                    oversized = true;
                    break;
                }
                write!(text, "{}", row.get::<_, i64>(0)?).unwrap();
                if !append_fields(row, &mut text, MAX_BYTES - 1)? {
                    oversized = true;
                    break;
                }
                text.push('\n');
            }
            drop(source_rows);
            if text.is_empty() {
                connection.execute(
                    "DELETE FROM main.row_search_blocks_v1 WHERE bucket=?1",
                    [bucket],
                )?;
            } else {
                // NULL 待刷新，空 BLOB 表示原文过长，查询时逐条读取。
                let body = if oversized {
                    Vec::new()
                } else {
                    compress(text.as_bytes())
                };
                save.execute(params![bucket, body])?;
            }
        }
    }
}

fn bounds(bucket: i64) -> [i64; 2] {
    let start = bucket << SHIFT;
    [start, start | ((1 << SHIFT) - 1)]
}

fn append_fields(row: &Row<'_>, text: &mut String, limit: usize) -> Result<bool> {
    for i in 1..=SEARCH_COLUMNS.len() {
        let field = row.get_ref(i)?.as_str_or_null()?.unwrap_or_default();
        if field.len() >= limit.saturating_sub(text.len()) {
            return Ok(false);
        }
        text.push(' ');
        append_normalized(text, field);
    }
    Ok(true)
}

fn original_rows(mut rows: Rows<'_>, mut visit: impl FnMut(i64, &str) -> Result<()>) -> Result<()> {
    let mut fields = String::with_capacity(2048);
    while let Some(row) = rows.next()? {
        fields.clear();
        append_fields(row, &mut fields, usize::MAX)?;
        visit(row.get(0)?, &fields)?;
    }
    Ok(())
}

pub(super) enum Scope<'a> {
    All,
    Prefix,
    Filtered(&'a str, &'a [Value]),
}

pub(super) fn refine(connection: &Connection, table: &str, word: &str) -> Result<()> {
    connection.execute_batch(&format!(
        "CREATE TEMP TABLE query_prefix_blocks AS SELECT DISTINCT id >> {SHIFT} AS bucket FROM {table};
         DELETE FROM {table};"
    ))?;
    find(connection, table, &[word], None, Scope::Prefix)?;
    connection.execute_batch("DROP TABLE temp.query_prefix_blocks")
}

pub(super) fn find(
    connection: &Connection,
    table: &str,
    terms: &[&str],
    pinned: Option<i64>,
    scope: Scope<'_>,
) -> Result<usize> {
    let mut insert = connection.prepare(&format!("INSERT INTO {table}(id) VALUES (?1)"))?;
    let mut count = 0;
    let mut visit = |id: i64, fields: &str| {
        if pinned == Some(id) || terms.iter().all(|word| fields.contains(word)) {
            count += insert.execute([id])?;
        }
        Ok(())
    };
    let restriction = match scope {
        Scope::All => "",
        Scope::Prefix => "WHERE bucket IN (SELECT bucket FROM temp.query_prefix_blocks)",
        Scope::Filtered(predicate, params) => {
            let mut source = connection.prepare(&format!("{SOURCE} WHERE {predicate}"))?;
            original_rows(source.query(params_from_iter(params.iter()))?, visit)?;
            return Ok(count);
        }
    };
    let mut select = connection.prepare(&format!(
        "SELECT bucket, body FROM main.row_search_blocks_v1 {restriction} ORDER BY bucket"
    ))?;
    let mut source =
        connection.prepare(&format!("{SOURCE} WHERE id BETWEEN ?1 AND ?2 ORDER BY id"))?;
    let mut blocks = select.query([])?;
    let mut bytes = vec![0; MAX_BYTES];
    let longest = terms
        .iter()
        .max_by_key(|t| t.len())
        .copied()
        .unwrap_or_default();
    while let Some(block) = blocks.next()? {
        let bucket = block.get::<_, i64>(0)?;
        let body = block.get_ref(1)?.as_blob()?;
        let Some(text) = decoded_block(body, &mut bytes) else {
            original_rows(source.query(bounds(bucket))?, &mut visit)?;
            continue;
        };
        if pinned.is_none_or(|id| id >> SHIFT != bucket) && !text.contains(longest) {
            continue;
        }
        // 规范化会移除所有空白，字段间的空格与行尾换行不会被检索词跨越。
        for line in text.lines() {
            let (id, fields) = line.split_once(' ').ok_or(rusqlite::Error::InvalidQuery)?;
            visit(
                id.parse().map_err(|_| rusqlite::Error::InvalidQuery)?,
                fields,
            )?;
        }
    }
    Ok(count)
}

fn decoded_block<'a>(body: &[u8], buffer: &'a mut [u8]) -> Option<&'a str> {
    if body.is_empty() {
        return None;
    }
    let length = decompress_into(body, buffer).ok()?;
    std::str::from_utf8(&buffer[..length]).ok()
}
