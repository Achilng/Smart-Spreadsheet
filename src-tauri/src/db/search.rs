use std::fmt::Write;

use rusqlite::types::{Value, ValueRef};
use rusqlite::{Connection, params};

pub(super) const SEARCH_COLUMNS: [&str; 6] = [
    "image_path",
    "positive_prompt",
    "character_prompt",
    "negative_prompt",
    "note",
    "artists",
];

/// Only a whole decimal number (optionally prefixed by '#') refers to an image.
pub(super) fn search_row_id(search: &str) -> Option<i64> {
    let input = search.trim();
    let digits = input.strip_prefix('#').unwrap_or(input);
    if !digits.bytes().all(|c| c.is_ascii_digit()) {
        return None;
    }
    digits.parse().ok()
}

// Keep query normalization compatible with the existing separator-insensitive search.
#[cfg(test)]
pub(super) const SEARCH_SEPARATORS: &str = " \t\n\r\u{000B}\u{000C}\u{0085}\u{00A0}\u{1680}\u{2000}\u{2001}\u{2002}\u{2003}\u{2004}\u{2005}\u{2006}\u{2007}\u{2008}\u{2009}\u{200A}\u{2028}\u{2029}\u{202F}\u{205F}\u{3000},，_-";

pub(super) fn is_search_separator(c: char) -> bool {
    c.is_whitespace() || matches!(c, ',' | '，' | '_' | '-')
}

pub(super) fn normalize_search(search: &str) -> String {
    search
        .to_lowercase()
        .chars()
        .filter(|c| !is_search_separator(*c))
        .collect()
}

fn normalize_column(text: &str) -> String {
    // SQLite LOWER historically folds ASCII only. Preserve its matching semantics.
    let mut normalized = String::with_capacity(text.len());
    append_normalized(&mut normalized, text);
    normalized
}

pub(super) fn append_normalized(normalized: &mut String, text: &str) {
    normalized.extend(
        text.chars()
            .filter(|c| !is_search_separator(*c))
            .map(|c| c.to_ascii_lowercase()),
    );
}

// 每行 8 字节 ID + 64 字节掩码。最多约 72 MiB，剩余行仍由原查询扫描。
const MAX_MASK_ROWS: usize = 1 << 20;

#[derive(Debug, Default)]
pub(super) struct SearchGrams {
    rows: Vec<(i64, [u64; 8])>,
    complete: bool,
}

// 每个连续四字节映射到一个位。缺位可排除该行，碰撞仍由原 INSTR 精确核对。
fn mark(bits: &mut [u64; 8], text: &[u8]) {
    for gram in text.windows(4) {
        let key = u32::from_be_bytes(gram.try_into().unwrap());
        let bit = (key.wrapping_mul(0x9e3779b1) >> 23) as usize;
        bits[bit / 64] |= 1 << (bit % 64);
    }
}

impl SearchGrams {
    fn reserve_row(&mut self) -> bool {
        if self.rows.len() % 16_384 == 0
            && crate::memory::pressure() != crate::memory::Pressure::Normal
        {
            *self = Self::default();
            return false;
        }
        self.rows.len() < MAX_MASK_ROWS && self.rows.try_reserve(1).is_ok()
    }

    fn extend(&mut self, connection: &Connection, limit: usize) -> rusqlite::Result<()> {
        if self.complete || self.rows.len() == MAX_MASK_ROWS {
            return Ok(());
        }
        let after = self
            .rows
            .last()
            .map(|(id, _)| format!("WHERE id > {id}"))
            .unwrap_or_default();
        let mut select = connection.prepare(&format!(
            "SELECT id, {} FROM main.row_search_v1 {after} ORDER BY id LIMIT {limit}",
            SEARCH_COLUMNS.join(", ")
        ))?;
        let before = self.rows.len();
        let mut rows = select.query([])?;
        while let Some(row) = rows.next()? {
            if !self.reserve_row() {
                return Ok(());
            }
            let mut bits = [0; 8];
            for i in 1..=SEARCH_COLUMNS.len() {
                if let ValueRef::Text(text) = row.get_ref(i)? {
                    mark(&mut bits, text);
                }
            }
            self.rows.push((row.get(0)?, bits));
        }
        self.complete = self.rows.len() - before < limit;
        Ok(())
    }

    pub(super) fn candidate_clause(
        &mut self,
        connection: &Connection,
        terms: &[Value],
        pinned: Option<i64>,
    ) -> rusqlite::Result<String> {
        let mut bits = [0; 8];
        for term in terms {
            if let Value::Text(text) = term {
                mark(&mut bits, text.as_bytes());
            }
        }
        if bits == [0; 8] {
            return Ok(String::new());
        }
        if self.rows.is_empty() {
            self.extend(connection, 1024)?;
        }
        let matches = |(_, row): &&(i64, [u64; 8])| row.iter().zip(bits).all(|(b, m)| b & m == m);
        if self.rows.is_empty()
            || (!self.complete
                && self.rows.iter().take(1024).filter(matches).take(64).count() == 64)
        {
            return Ok(String::new());
        }
        self.extend(connection, 65_536)?;
        let Some(&(last, _)) = self.rows.last() else {
            return Ok(String::new());
        };
        let mut ids = String::new();
        for (i, id) in self
            .rows
            .iter()
            .filter(matches)
            .map(|r| r.0)
            .chain(pinned)
            .enumerate()
        {
            if i >= 2048 {
                return Ok(String::new());
            }
            if i != 0 {
                ids.push(',');
            }
            write!(ids, "{id}").unwrap();
        }
        let condition = match (ids.is_empty(), self.complete) {
            (true, true) => "0".to_owned(),
            (true, false) => format!("search_text.id > {last}"),
            (false, true) => format!("search_text.id IN ({ids})"),
            (false, false) => format!("search_text.id IN ({ids}) OR search_text.id > {last}"),
        };
        Ok(format!(" AND ({condition})"))
    }
}

pub(super) fn prepare_search_text(
    connection: &Connection,
    mut grams: Option<&mut SearchGrams>,
) -> rusqlite::Result<()> {
    let initialized: bool = connection.query_row(
        "SELECT EXISTS(SELECT 1 FROM main.sqlite_schema WHERE type='table' AND name='row_search_v1')",
        [],
        |row| row.get(0),
    )?;
    if !initialized {
        connection.execute_batch(
        "CREATE TABLE main.row_search_v1 (
            id INTEGER PRIMARY KEY,
            image_path TEXT, positive_prompt TEXT, character_prompt TEXT,
            negative_prompt TEXT, note TEXT, artists TEXT
         ) STRICT;
         CREATE INDEX row_search_pending_v1 ON row_search_v1(id) WHERE image_path IS NULL;
         CREATE TRIGGER row_search_update_v1
         AFTER UPDATE OF id, image_path, positive_prompt, character_prompt, negative_prompt, note, artists ON main.rows
         WHEN OLD.id IS NOT NEW.id OR OLD.image_path IS NOT NEW.image_path
           OR OLD.positive_prompt IS NOT NEW.positive_prompt
           OR OLD.character_prompt IS NOT NEW.character_prompt
           OR OLD.negative_prompt IS NOT NEW.negative_prompt
           OR OLD.note IS NOT NEW.note OR OLD.artists IS NOT NEW.artists
         BEGIN
             DELETE FROM row_search_v1 WHERE id = OLD.id;
             INSERT INTO row_search_v1(id) VALUES (NEW.id);
         END;
         CREATE TRIGGER row_search_delete_v1 AFTER DELETE ON main.rows
         BEGIN DELETE FROM row_search_v1 WHERE id = OLD.id; END;
         CREATE TRIGGER row_search_insert_v1 AFTER INSERT ON main.rows
         BEGIN
             INSERT INTO row_search_v1(id) VALUES (NEW.id)
             ON CONFLICT(id) DO UPDATE SET image_path = NULL;
         END;",
        )?;
        let mut select = connection.prepare(
            "SELECT id, image_path, positive_prompt, character_prompt, negative_prompt, note, artists
             FROM main.rows ORDER BY id",
        )?;
        let mut insert = connection.prepare(
            "INSERT INTO main.row_search_v1
             (id, image_path, positive_prompt, character_prompt, negative_prompt, note, artists)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
        )?;
        let mut rows = select.query([])?;
        while let Some(row) = rows.next()? {
            if let Some(cache) = grams.as_deref_mut()
                && !cache.reserve_row()
            {
                grams = None;
            }
            write_search_row(row, &mut insert, grams.as_deref_mut())?;
        }
        if let Some(cache) = grams {
            cache.complete = true;
        }
        return Ok(());
    }
    let mut pending = connection.prepare(
        "SELECT id FROM main.row_search_v1 INDEXED BY row_search_pending_v1
         WHERE image_path IS NULL ORDER BY id LIMIT 512",
    )?;
    let mut pending_ids = || {
        pending
            .query_map([], |row| row.get::<_, i64>(0))?
            .collect::<rusqlite::Result<Vec<_>>>()
    };
    let mut ids = pending_ids()?;
    if ids.is_empty() {
        return Ok(());
    }
    let mut select = connection.prepare(
        "SELECT id, image_path, positive_prompt, character_prompt, negative_prompt, note, artists
         FROM main.rows WHERE id = ?1",
    )?;
    let mut update = connection.prepare(
        "UPDATE main.row_search_v1 SET image_path=?2, positive_prompt=?3, character_prompt=?4,
         negative_prompt=?5, note=?6, artists=?7 WHERE id=?1",
    )?;
    while !ids.is_empty() {
        for id in ids {
            select.query_row([id], |row| write_search_row(row, &mut update, None))?;
        }
        ids = pending_ids()?;
    }
    Ok(())
}

fn write_search_row(
    row: &rusqlite::Row<'_>,
    statement: &mut rusqlite::Statement<'_>,
    grams: Option<&mut SearchGrams>,
) -> rusqlite::Result<()> {
    let id = row.get::<_, i64>(0)?;
    let text = |index| -> rusqlite::Result<String> {
        let source = row.get_ref(index)?.as_str_or_null()?.unwrap_or_default();
        Ok(normalize_column(source))
    };
    let fields = [text(1)?, text(2)?, text(3)?, text(4)?, text(5)?, text(6)?];
    if let Some(cache) = grams {
        let mut bits = [0; 8];
        for field in &fields {
            mark(&mut bits, field.as_bytes());
        }
        cache.rows.push((id, bits));
    }
    statement.execute(params![
        id, fields[0], fields[1], fields[2], fields[3], fields[4], fields[5]
    ])?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn seed(connection: &Connection) {
        connection.execute_batch(
            "CREATE TABLE rows (id INTEGER PRIMARY KEY, image_path TEXT, positive_prompt TEXT,
              character_prompt TEXT, negative_prompt TEXT, note TEXT, artists TEXT, group_id INTEGER);
             INSERT INTO rows(id, note) VALUES (1, 'Alpha Beta'), (2, 'UNCHANGED');",
        ).unwrap();
    }

    fn cached_note(connection: &Connection, id: i64) -> String {
        connection
            .query_row(
                "SELECT note FROM main.row_search_v1 WHERE id = ?1",
                [id],
                |r| r.get(0),
            )
            .unwrap()
    }

    #[test]
    fn search_cache_reuses_text_and_refreshes_only_changed_rows() {
        let connection = Connection::open_in_memory().unwrap();
        seed(&connection);
        prepare_search_text(&connection, None).unwrap();
        let writes = connection.total_changes();
        prepare_search_text(&connection, None).unwrap();
        assert_eq!(
            connection.total_changes(),
            writes,
            "unchanged search must not rebuild text"
        );
        connection
            .execute("UPDATE rows SET group_id = 4, note = note WHERE id = 1", [])
            .unwrap();
        assert_eq!(cached_note(&connection, 1), "alphabeta");
        connection
            .execute("UPDATE rows SET note = 'Changed' WHERE id = 1", [])
            .unwrap();
        assert_eq!(cached_note(&connection, 2), "unchanged");
        let writes = connection.total_changes();
        prepare_search_text(&connection, None).unwrap();
        assert_eq!(
            connection.total_changes() - writes,
            1,
            "only edited text is rebuilt"
        );
        assert_eq!(cached_note(&connection, 1), "changed");
        connection.execute_batch("DELETE FROM rows WHERE id = 1; INSERT INTO rows(id, note) VALUES (1, 'Reused'), (3, 'New');").unwrap();
        prepare_search_text(&connection, None).unwrap();
        assert_eq!(cached_note(&connection, 1), "reused");
        assert_eq!(cached_note(&connection, 3), "new");
        connection
            .execute("DELETE FROM rows WHERE id = 3", [])
            .unwrap();
        let count: i64 = connection
            .query_row("SELECT COUNT(*) FROM main.row_search_v1", [], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(count, 2);
    }

    #[test]
    fn search_cache_invalidation_rolls_back_with_failed_edit() {
        let mut connection = Connection::open_in_memory().unwrap();
        seed(&connection);
        prepare_search_text(&connection, None).unwrap();
        let tx = connection.transaction().unwrap();
        tx.execute("UPDATE rows SET note = 'Temporary' WHERE id = 1", [])
            .unwrap();
        prepare_search_text(&tx, None).unwrap();
        assert_eq!(cached_note(&tx, 1), "temporary");
        tx.rollback().unwrap();
        assert_eq!(cached_note(&connection, 1), "alphabeta");
    }

    #[test]
    fn search_cache_observes_other_connections() {
        let uri = format!(
            "file:search-cache-external-{}?mode=memory&cache=shared",
            std::process::id()
        );
        let connection = Connection::open(&uri).unwrap();
        seed(&connection);
        prepare_search_text(&connection, None).unwrap();
        let other = Connection::open(&uri).unwrap();
        other
            .execute_batch(
                "UPDATE rows SET note = 'External' WHERE id = 1;
            DELETE FROM rows WHERE id = 2; INSERT INTO rows(id, note) VALUES (3, 'Imported');",
            )
            .unwrap();
        prepare_search_text(&connection, None).unwrap();
        assert_eq!(cached_note(&connection, 1), "external");
        assert_eq!(cached_note(&connection, 3), "imported");
        let count: i64 = connection
            .query_row("SELECT COUNT(*) FROM main.row_search_v1", [], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(count, 2);
    }

    #[test]
    fn column_normalization_matches_legacy_sql() {
        let connection = Connection::open_in_memory().unwrap();
        let sql = SEARCH_SEPARATORS
            .chars()
            .fold("LOWER(COALESCE(?1, ''))".to_owned(), |sql, c| {
                format!("REPLACE({sql}, CHAR({}), '')", c as u32)
            });
        for text in [
            format!("ALPHA{SEARCH_SEPARATORS}Beta"),
            "中文 ÉÖİ ABC %'\\\0".into(),
        ] {
            let legacy: String = connection
                .query_row(&format!("SELECT {sql}"), [&text], |r| r.get(0))
                .unwrap();
            assert_eq!(normalize_column(&text), legacy);
        }
    }
}
