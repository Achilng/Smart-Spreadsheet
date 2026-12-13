use std::collections::HashMap;
use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use rusqlite::{Connection, OpenFlags, Row};
use serde::Serialize;

use super::tags::{TARGET_ROWS_TABLE, create_selection_rows, target_row_count};
use super::{RowSelection, TagMutationError, artist_matching, library_filters};

#[derive(Serialize)]
pub(crate) struct Snapshot {
    rows: Vec<SnapshotRow>,
    texts: Vec<String>,
    presets: Vec<Preset>,
}

#[derive(Serialize)]
struct Preset {
    name: String,
    text: String,
}

#[derive(Serialize)]
struct SnapshotRow(i64, i64, i64, i64, i64, i64, Option<f64>, Option<f64>, i64);

#[derive(Default)]
struct Texts(HashMap<String, i64>);

impl Texts {
    fn index(&mut self, row: &Row<'_>, column: usize) -> rusqlite::Result<i64> {
        let Some(text) = row.get_ref(column)?.as_str_or_null()? else {
            return Ok(-1);
        };
        if let Some(&id) = self.0.get(text) {
            return Ok(id);
        }
        let id = self.0.len() as i64;
        self.0.insert(text.to_owned(), id);
        Ok(id)
    }

    fn finish(self) -> Vec<String> {
        let mut texts = vec![String::new(); self.0.len()];
        for (text, index) in self.0 {
            texts[index as usize] = text;
        }
        texts
    }
}

pub(crate) fn snapshot(
    path: &Path,
    selection: &RowSelection,
    cancel: Arc<AtomicBool>,
    progress: impl Fn(usize, usize),
) -> Result<Snapshot, TagMutationError> {
    let builds_search_cache =
        matches!(selection, RowSelection::Filtered { search, .. } if !search.trim().is_empty());
    let access = if builds_search_cache {
        OpenFlags::SQLITE_OPEN_READ_WRITE
    } else {
        OpenFlags::SQLITE_OPEN_READ_ONLY
    };
    let mut connection =
        Connection::open_with_flags(path, access | OpenFlags::SQLITE_OPEN_NO_MUTEX)?;
    connection.busy_timeout(Duration::from_secs(3))?;
    connection.execute_batch("PRAGMA temp_store = MEMORY")?;
    artist_matching::register(&connection)?;
    library_filters::register(&connection)?;
    connection.progress_handler(4096, Some(move || cancel.load(Ordering::Relaxed)))?;
    let transaction = connection.transaction()?;
    create_selection_rows(&transaction, selection)?;
    let total = target_row_count(&transaction)? as usize;
    progress(0, total);
    let mut last = Instant::now();
    let mut rows = Vec::with_capacity(total);
    let mut texts = Texts::default();
    {
        let mut query = transaction.prepare(&format!(
            "SELECT rows.id, rows.positive_prompt, rows.character_prompt,
                    CASE WHEN rows.metadata_failed THEN rows.negative_prompt
                         ELSE COALESCE(rows.negative_prompt, '') END,
                    rows.artist_match_key, rows.generation_sampler,
                    rows.generation_scale, rows.generation_cfg_rescale, rows.artists
             FROM {TARGET_ROWS_TABLE} AS target
             JOIN rows ON rows.id = target.id
             ORDER BY target.id"
        ))?;
        let mut result = query.query([])?;
        while let Some(row) = result.next()? {
            rows.push(SnapshotRow(
                row.get(0)?,
                texts.index(row, 1)?,
                texts.index(row, 2)?,
                texts.index(row, 3)?,
                texts.index(row, 4)?,
                texts.index(row, 5)?,
                row.get(6)?,
                row.get(7)?,
                texts.index(row, 8)?,
            ));
            if rows.len() % 256 == 0 && last.elapsed() >= Duration::from_millis(75) {
                progress(rows.len(), total);
                last = Instant::now();
            }
        }
    }
    let presets = transaction
        .prepare("SELECT name, text FROM negative_presets ORDER BY id")?
        .query_map([], |row| {
            Ok(Preset {
                name: row.get(0)?,
                text: row.get(1)?,
            })
        })?
        .collect::<rusqlite::Result<_>>()?;
    transaction.commit()?;
    progress(rows.len(), total);
    Ok(Snapshot {
        rows,
        texts: texts.finish(),
        presets,
    })
}
