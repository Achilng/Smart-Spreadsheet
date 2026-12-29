use rusqlite::{OptionalExtension, TransactionBehavior, params};
use serde::{Deserialize, Serialize};

use super::style_extraction::prompt_hash;
use super::tags::{
    RowSelection, TARGET_ROWS_TABLE, TagMutationError, create_selection_rows, drop_selection_tables,
};
use super::{Database, DatabaseError};
use crate::pipeline::prompt_text::{
    combined_artists, normalize_artist_name, prefix_artist_tag_in_prompt,
};

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PromptEditResult {
    pub affected_rows: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SinglePromptEditResult {
    pub affected_rows: u64,
    pub new_artists: Option<String>,
    pub artist_llm: Option<String>,
}

#[derive(Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub(crate) enum PromptEdit {
    Replace { find: String, replace: String },
    PrefixArtist { artist_name: String },
}

impl PromptEdit {
    fn needle(&self) -> &str {
        match self {
            Self::Replace { find, .. } => find,
            Self::PrefixArtist { artist_name } => normalize_artist_name(artist_name),
        }
    }

    fn rewrite(&self, prompt: &str) -> Option<String> {
        match self {
            Self::Replace { find, replace } => Some(prompt.replace(find, replace)),
            Self::PrefixArtist { .. } => prefix_artist_tag_in_prompt(prompt, self.needle()),
        }
    }
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PromptRowChange {
    row_id: i64,
    positive_prompt: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    original_artists: Option<OriginalArtists>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct OriginalArtists {
    artists: Option<String>,
    artist_llm: Option<String>,
    character_hash: Option<String>,
}

#[derive(Serialize, Deserialize)]
pub(crate) struct PromptChanges {
    edit: PromptEdit,
    rows: Vec<PromptRowChange>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PromptEditWithHistory {
    pub affected_rows: u64,
    pub changes: PromptChanges,
}

impl Database {
    pub fn update_positive_prompt(
        &mut self,
        row_id: i64,
        new_prompt: &str,
    ) -> Result<SinglePromptEditResult, TagMutationError> {
        let transaction = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let character_prompt: Option<String> = transaction.query_row(
            "SELECT character_prompt FROM rows WHERE id = ?1",
            [row_id],
            |row| row.get(0),
        )?;
        let artists_str = combined_artists(new_prompt, character_prompt.as_deref());
        let updated = transaction.execute(
            "UPDATE rows SET positive_prompt = ?2, artists = ?3, style_signature = ?4 WHERE id = ?1",
            rusqlite::params![
                row_id,
                new_prompt,
                &artists_str,
                crate::pipeline::style_signature_of(Some(new_prompt))
            ],
        )?;
        let (artists_str, artist_llm) = transaction.query_row(
            "SELECT artists, artist_llm FROM rows WHERE id = ?1",
            [row_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?;
        transaction.commit()?;
        Ok(SinglePromptEditResult {
            affected_rows: updated as u64,
            new_artists: artists_str,
            artist_llm,
        })
    }

    pub fn update_character_prompt(
        &mut self,
        row_id: i64,
        new_prompt: &str,
    ) -> Result<SinglePromptEditResult, TagMutationError> {
        let transaction = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let positive_prompt: Option<String> = transaction.query_row(
            "SELECT positive_prompt FROM rows WHERE id = ?1",
            [row_id],
            |row| row.get(0),
        )?;
        let artists_str =
            combined_artists(positive_prompt.as_deref().unwrap_or(""), Some(new_prompt));
        let updated = transaction.execute(
            "UPDATE rows SET character_prompt = ?2, artists = ?3 WHERE id = ?1",
            rusqlite::params![row_id, new_prompt, &artists_str],
        )?;
        let (artists_str, artist_llm) = transaction.query_row(
            "SELECT artists, artist_llm FROM rows WHERE id = ?1",
            [row_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?;
        transaction.commit()?;
        Ok(SinglePromptEditResult {
            affected_rows: updated as u64,
            new_artists: artists_str,
            artist_llm,
        })
    }

    pub fn update_negative_prompt(
        &mut self,
        row_id: i64,
        new_prompt: &str,
    ) -> Result<u64, TagMutationError> {
        let transaction = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let updated = transaction.execute(
            "UPDATE rows SET negative_prompt = ?2 WHERE id = ?1",
            rusqlite::params![row_id, new_prompt],
        )?;
        transaction.commit()?;
        Ok(updated as u64)
    }

    pub fn find_replace_prompt(
        &mut self,
        selection: &RowSelection,
        find: &str,
        replace: &str,
    ) -> Result<PromptEditResult, TagMutationError> {
        let edit = PromptEdit::Replace {
            find: find.into(),
            replace: replace.into(),
        };
        self.edit_selected_prompts(selection, &edit, None)
    }

    pub fn prepend_artist(
        &mut self,
        selection: &RowSelection,
        artist_name: &str,
    ) -> Result<PromptEditResult, TagMutationError> {
        let edit = PromptEdit::PrefixArtist {
            artist_name: artist_name.into(),
        };
        self.edit_selected_prompts(selection, &edit, None)
    }

    pub(crate) fn edit_prompts_with_history(
        &mut self,
        selection: &RowSelection,
        edit: PromptEdit,
    ) -> Result<PromptEditWithHistory, TagMutationError> {
        let mut rows = Vec::new();
        let result = self.edit_selected_prompts(selection, &edit, Some(&mut rows))?;
        Ok(PromptEditWithHistory {
            affected_rows: result.affected_rows,
            changes: PromptChanges { edit, rows },
        })
    }

    fn edit_selected_prompts(
        &mut self,
        selection: &RowSelection,
        edit: &PromptEdit,
        mut changes: Option<&mut Vec<PromptRowChange>>,
    ) -> Result<PromptEditResult, TagMutationError> {
        const BATCH_SIZE: usize = 256;
        let needle = edit.needle();
        if needle.is_empty() {
            return Ok(PromptEditResult { affected_rows: 0 });
        }
        let update_sql = match edit {
            PromptEdit::Replace { .. } => {
                "UPDATE rows SET positive_prompt = ?2, artists = ?3, style_signature = ?4 WHERE id = ?1"
            }
            PromptEdit::PrefixArtist { .. } => {
                "UPDATE rows SET positive_prompt = ?2, artists = ?3, style_signature = ?4,
                 artist_llm = NULL WHERE id = ?1"
            }
        };

        let transaction = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        create_selection_rows(&transaction, selection)?;
        let mut select = transaction.prepare(&format!(
            "SELECT t.id, r.positive_prompt, r.character_prompt,
                    CASE WHEN ?3 THEN r.artists END, CASE WHEN ?3 THEN r.artist_llm END
             FROM {TARGET_ROWS_TABLE} AS t CROSS JOIN rows AS r ON r.id = t.id
             WHERE t.id >= ?1 AND INSTR(r.positive_prompt, ?2) > 0
             ORDER BY t.id LIMIT {BATCH_SIZE}"
        ))?;
        let mut update = transaction.prepare(update_sql)?;
        let mut protected_artists =
            transaction.prepare("SELECT artists FROM rows WHERE id = ?1")?;
        let mut count = 0u64;
        let mut next_id = Some(i64::MIN);
        while let Some(start) = next_id {
            let batch: Vec<_> = select
                .query_map(params![start, needle, changes.is_some()], |row| {
                    Ok((
                        row.get::<_, i64>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, Option<String>>(2)?,
                        row.get::<_, Option<String>>(3)?,
                        row.get::<_, Option<String>>(4)?,
                    ))
                })?
                .collect::<rusqlite::Result<_>>()?;
            next_id = batch
                .get(BATCH_SIZE - 1)
                .and_then(|row| row.0.checked_add(1));
            for (row_id, positive_prompt, character, artists, artist_llm) in batch {
                let Some(new_prompt) = edit.rewrite(&positive_prompt) else {
                    continue;
                };
                let character = character.as_deref();
                let mut new_artists = combined_artists(&new_prompt, character);
                let written = update.execute(params![
                    row_id,
                    new_prompt,
                    new_artists,
                    crate::pipeline::style_signature_of(Some(&new_prompt))
                ])?;
                count += match edit {
                    PromptEdit::Replace { .. } => 1,
                    PromptEdit::PrefixArtist { .. } => written as u64,
                };
                let Some(changes) = changes.as_deref_mut().filter(|_| written > 0) else {
                    continue;
                };
                if new_prompt == positive_prompt {
                    if artist_llm.is_some() {
                        new_artists = protected_artists.query_row([row_id], |r| r.get(0))?;
                    }
                    if new_artists == artists {
                        continue;
                    }
                }
                let original_artists = (artist_llm.is_some()
                    || artists != combined_artists(&positive_prompt, character))
                .then(|| OriginalArtists {
                    artists,
                    artist_llm,
                    character_hash: character.map(prompt_hash),
                });
                changes.push(PromptRowChange {
                    row_id,
                    positive_prompt,
                    original_artists,
                });
            }
        }
        drop(select);
        drop(update);
        drop(protected_artists);
        drop_selection_tables(&transaction)?;
        transaction.commit()?;
        self.bump_data_version();
        Ok(PromptEditResult {
            affected_rows: count,
        })
    }

    pub(crate) fn apply_prompt_changes(
        &mut self,
        changes: &PromptChanges,
        reverse: bool,
    ) -> Result<u64, DatabaseError> {
        let invalid_history = || DatabaseError::IntegrityCheckFailed("提示词编辑记录无效".into());
        if changes.edit.needle().is_empty() {
            return Err(invalid_history());
        }
        let transaction = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let mut current = transaction.prepare(
            "SELECT character_prompt,
                    CASE WHEN ?2 THEN CAST(json_extract(artist_llm, '$.artistString') AS TEXT) END
             FROM rows WHERE id = ?1",
        )?;
        let mut update = transaction.prepare(
            "UPDATE rows SET positive_prompt = ?2, artists = ?3, style_signature = ?4,
             artist_llm = NULL WHERE id = ?1 AND positive_prompt IS ?5
                AND artists IS ?6 AND artist_llm IS ?7",
        )?;
        let mut restore_llm =
            transaction.prepare("UPDATE rows SET artist_llm = ?2 WHERE id = ?1")?;
        let mut previous_id = 0;
        for row in &changes.rows {
            if row.row_id <= previous_id {
                return Err(invalid_history());
            }
            previous_id = row.row_id;
            let rewritten = changes
                .edit
                .rewrite(&row.positive_prompt)
                .ok_or_else(invalid_history)?;
            let original = row.original_artists.as_ref();
            let old_llm = original.and_then(|a| a.artist_llm.as_deref());
            let new_llm = old_llm.filter(|_| rewritten == row.positive_prompt);
            let (character, protected): (Option<String>, Option<String>) = current
                .query_row(params![row.row_id, new_llm.is_some()], |r| {
                    Ok((r.get(0)?, r.get(1)?))
                })
                .optional()?
                .ok_or(DatabaseError::RowNotFound(row.row_id))?;
            let character = character.as_deref();
            let old_artists = match original {
                Some(prior) if prior.character_hash != character.map(prompt_hash) => {
                    return Err(DatabaseError::PromptEditConflict(row.row_id));
                }
                Some(prior) => prior.artists.clone(),
                None => combined_artists(&row.positive_prompt, character),
            };
            let new_artists = if new_llm.is_some() {
                protected
            } else {
                combined_artists(&rewritten, character)
            };
            let before = (&row.positive_prompt, old_artists, old_llm);
            let after = (&rewritten, new_artists, new_llm);
            let ((expected, expected_artists, expected_llm), (prompt, artists, llm)) = if reverse {
                (after, before)
            } else {
                (before, after)
            };
            let written = update.execute(params![
                row.row_id,
                prompt,
                artists,
                crate::pipeline::style_signature_of(Some(prompt)),
                expected,
                expected_artists,
                expected_llm
            ])?;
            if written != 1 {
                return Err(DatabaseError::PromptEditConflict(row.row_id));
            }
            if let Some(llm) = llm
                && restore_llm.execute(params![row.row_id, llm])? != 1
            {
                return Err(DatabaseError::RowNotFound(row.row_id));
            }
        }
        drop(current);
        drop(update);
        drop(restore_llm);
        transaction.commit()?;
        self.bump_data_version();
        Ok(changes.rows.len() as u64)
    }
}

#[cfg(test)]
mod tests {
    use std::collections::HashSet;

    use super::super::tags::RowSelection;
    use super::super::test_support::database_with_rows;
    use crate::pipeline::prompt_text::{
        normalized_bare_tag_in_fragment, normalized_explicit_artist_tag_in_fragment,
        prefix_known_artist_tags_in_prompt,
    };

    #[test]
    fn xml_prompt_edits_refresh_artist_comparison_and_keep_legacy_fallback() {
        let mut db = database_with_rows(2);
        let body = "0.8::a, b::, a";
        db.update_positive_prompt(
            1,
            &format!("<artist>{body}</artist><style>year_2025</style> girl"),
        )
        .unwrap();
        db.update_positive_prompt(
            2,
            &format!("<artist> {body} </artist><style>year_2026</style> boy"),
        )
        .unwrap();
        let page = db.query_compare_same_artists(1, 0, 24).unwrap();
        assert_eq!(page.total_count, 1);
        assert_eq!(page.rows[0].id, 2);
        assert_eq!(db.row_ids_with_artists(body).unwrap(), vec![1, 2]);
        let changed = db
            .update_character_prompt(1, "girl <artist>0.5::c::</artist>")
            .unwrap();
        assert_eq!(
            changed.new_artists.as_deref(),
            Some("0.8::a, b::, a\n0.5::c::")
        );
        assert_eq!(
            db.query_compare_same_artists(1, 0, 24).unwrap().total_count,
            0
        );
        db.update_character_prompt(1, "girl").unwrap();
        db.update_positive_prompt(1, "artist:legacy, quality")
            .unwrap();
        assert_eq!(db.row_ids_with_artists("artist:legacy").unwrap(), vec![1]);
    }

    #[test]
    fn update_single_row_prompt_and_reextracts_artists() {
        let mut db = database_with_rows(3);
        let result = db
            .update_positive_prompt(1, "artist:alice, best quality, artist:bob")
            .unwrap();
        assert_eq!(result.affected_rows, 1);

        let (prompt, artists): (String, String) = db
            .connection
            .query_row(
                "SELECT positive_prompt, artists FROM rows WHERE id = 1",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap();
        assert_eq!(prompt, "artist:alice, best quality, artist:bob");
        assert_eq!(artists, "artist:alice\nartist:bob");
    }

    #[test]
    fn editing_either_prompt_reextracts_artists_from_both_fields() {
        let mut db = database_with_rows(1);
        let character = db
            .update_character_prompt(1, "1girl, artist:character")
            .unwrap();
        assert_eq!(character.new_artists.as_deref(), Some("artist:character"));

        let positive = db
            .update_positive_prompt(1, "best quality, artist:base")
            .unwrap();
        assert_eq!(
            positive.new_artists.as_deref(),
            Some("artist:base\nartist:character")
        );

        let row: (String, String, String) = db
            .connection
            .query_row(
                "SELECT positive_prompt, character_prompt, artists FROM rows WHERE id = 1",
                [],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .unwrap();
        assert_eq!(
            row,
            (
                "best quality, artist:base".into(),
                "1girl, artist:character".into(),
                "artist:base\nartist:character".into()
            )
        );
    }

    #[test]
    fn update_prompt_falls_back_when_last_explicit_artist_is_removed() {
        let mut db = database_with_rows(1);
        db.update_positive_prompt(1, "artist:x").unwrap();
        db.update_positive_prompt(1, "best quality, 1girl").unwrap();

        let artists: Option<String> = db
            .connection
            .query_row("SELECT artists FROM rows WHERE id = 1", [], |row| {
                row.get(0)
            })
            .unwrap();
        assert_eq!(artists.as_deref(), Some("best quality, 1girl"));
        let empty = db.update_positive_prompt(1, "  ").unwrap();
        assert_eq!(empty.new_artists, None);
    }

    #[test]
    fn find_replace_modifies_matching_rows_only() {
        let mut db = database_with_rows(3);
        db.update_positive_prompt(1, "best quality, artist:alice, masterpiece")
            .unwrap();
        db.update_positive_prompt(2, "best quality, 1girl").unwrap();
        db.update_positive_prompt(3, "best quality, artist:alice, 1boy")
            .unwrap();

        let result = db
            .find_replace_prompt(
                &RowSelection::Explicit {
                    row_ids: vec![1, 2, 3],
                },
                "best quality",
                "amazing quality",
            )
            .unwrap();
        assert_eq!(result.affected_rows, 3);

        let p1: String = db
            .connection
            .query_row("SELECT positive_prompt FROM rows WHERE id = 1", [], |row| {
                row.get(0)
            })
            .unwrap();
        assert!(p1.starts_with("amazing quality"));
    }

    #[test]
    fn find_replace_reextracts_artists() {
        let mut db = database_with_rows(1);
        db.update_positive_prompt(1, "artist:old_name, best quality")
            .unwrap();

        db.find_replace_prompt(
            &RowSelection::Explicit { row_ids: vec![1] },
            "artist:old_name",
            "artist:new_name",
        )
        .unwrap();

        let artists: String = db
            .connection
            .query_row("SELECT artists FROM rows WHERE id = 1", [], |row| {
                row.get(0)
            })
            .unwrap();
        assert_eq!(artists, "artist:new_name");
    }

    #[test]
    fn find_replace_empty_find_is_noop() {
        let mut db = database_with_rows(1);
        let result = db
            .find_replace_prompt(
                &RowSelection::Explicit { row_ids: vec![1] },
                "",
                "something",
            )
            .unwrap();
        assert_eq!(result.affected_rows, 0);
    }

    #[test]
    fn prepend_artist_prefixes_matching_bare_tag_only() {
        let mut db = database_with_rows(3);
        db.update_positive_prompt(1, "best quality, parsley_f, masterpiece")
            .unwrap();
        db.update_positive_prompt(2, "best quality, parsley_fx, masterpiece")
            .unwrap();
        db.update_positive_prompt(3, "best quality, artist:parsley_f, masterpiece")
            .unwrap();

        let result = db
            .prepend_artist(
                &RowSelection::Explicit {
                    row_ids: vec![1, 2, 3],
                },
                "parsley_f",
            )
            .unwrap();
        assert_eq!(result.affected_rows, 1);

        let p1: String = db
            .connection
            .query_row("SELECT positive_prompt FROM rows WHERE id = 1", [], |row| {
                row.get(0)
            })
            .unwrap();
        assert_eq!(p1, "best quality, artist:parsley_f, masterpiece");

        let p2: String = db
            .connection
            .query_row("SELECT positive_prompt FROM rows WHERE id = 2", [], |row| {
                row.get(0)
            })
            .unwrap();
        assert_eq!(p2, "best quality, parsley_fx, masterpiece");

        let p3: String = db
            .connection
            .query_row("SELECT positive_prompt FROM rows WHERE id = 3", [], |row| {
                row.get(0)
            })
            .unwrap();
        assert_eq!(p3, "best quality, artist:parsley_f, masterpiece");

        let a1: String = db
            .connection
            .query_row("SELECT artists FROM rows WHERE id = 1", [], |row| {
                row.get(0)
            })
            .unwrap();
        assert_eq!(a1, "artist:parsley_f");
    }

    #[test]
    fn prepend_artist_preserves_novelai_weights_and_wrappers() {
        let mut db = database_with_rows(1);
        db.update_positive_prompt(
            1,
            "0.7::parsley_f, (parsley_f:1.2), {parsley_f}, [parsley_f], 0.5::parsley_f::, 0.6::artist:parsley_f",
        )
        .unwrap();

        let result = db
            .prepend_artist(&RowSelection::Explicit { row_ids: vec![1] }, "parsley_f")
            .unwrap();
        assert_eq!(result.affected_rows, 1);

        let prompt: String = db
            .connection
            .query_row("SELECT positive_prompt FROM rows WHERE id = 1", [], |row| {
                row.get(0)
            })
            .unwrap();
        assert_eq!(
            prompt,
            "0.7::artist:parsley_f, (artist:parsley_f:1.2), {artist:parsley_f}, [artist:parsley_f], 0.5::artist:parsley_f::, 0.6::artist:parsley_f"
        );
    }

    #[test]
    fn prepend_artist_handles_null_prompt_as_noop() {
        let mut db = database_with_rows(1);
        db.connection
            .execute("UPDATE rows SET positive_prompt = NULL WHERE id = 1", [])
            .unwrap();

        let result = db
            .prepend_artist(&RowSelection::Explicit { row_ids: vec![1] }, "bob")
            .unwrap();
        assert_eq!(result.affected_rows, 0);

        let prompt: Option<String> = db
            .connection
            .query_row("SELECT positive_prompt FROM rows WHERE id = 1", [], |row| {
                row.get(0)
            })
            .unwrap();
        assert_eq!(prompt, None);
    }

    #[test]
    fn prepend_artist_empty_name_is_noop() {
        let mut db = database_with_rows(1);
        let result = db
            .prepend_artist(&RowSelection::Explicit { row_ids: vec![1] }, "  ")
            .unwrap();
        assert_eq!(result.affected_rows, 0);
    }

    #[test]
    fn automatic_artist_matching_unwraps_weights_and_skips_existing_prefixes() {
        assert_eq!(
            normalized_bare_tag_in_fragment(" 0.7::(Parsley_F:1.2):: ").as_deref(),
            Some("parsley_f")
        );
        assert_eq!(
            normalized_bare_tag_in_fragment("rourow ::").as_deref(),
            Some("rourow")
        );
        assert_eq!(normalized_bare_tag_in_fragment("artist:parsley_f"), None);
        assert_eq!(
            normalized_explicit_artist_tag_in_fragment(" 0.7::{Artist:Parsley_F:1.2}:: ")
                .as_deref(),
            Some("parsley_f")
        );
        assert_eq!(
            normalized_explicit_artist_tag_in_fragment("artist:rourow ::").as_deref(),
            Some("rourow")
        );
        assert_eq!(
            normalized_explicit_artist_tag_in_fragment("parsley_f"),
            None
        );
    }

    #[test]
    fn automatic_artist_prefixing_handles_multiple_names_in_one_pass() {
        let selected = HashSet::from(["parsley_f".to_owned(), "other_artist".to_owned()]);
        let (rewritten, matched) = prefix_known_artist_tags_in_prompt(
            "best quality, 0.7::Parsley_F::, (other_artist:1.2), artist:parsley_f, parsley_fx",
            &selected,
        )
        .unwrap();

        assert_eq!(
            rewritten,
            "best quality, 0.7::artist:Parsley_F::, (artist:other_artist:1.2), artist:parsley_f, parsley_fx"
        );
        assert_eq!(matched, vec!["other_artist", "parsley_f"]);
    }

    #[test]
    fn artist_prefixing_preserves_cross_comma_numerical_weight_closer() {
        let prompt = "1::artist:huangdanlan, rourow ::,";
        assert_eq!(
            super::prefix_artist_tag_in_prompt(prompt, "rourow").as_deref(),
            Some("1::artist:huangdanlan, artist:rourow ::,")
        );

        let selected = HashSet::from(["rourow".to_owned()]);
        let (rewritten, matched) = prefix_known_artist_tags_in_prompt(prompt, &selected).unwrap();
        assert_eq!(rewritten, "1::artist:huangdanlan, artist:rourow ::,");
        assert_eq!(matched, vec!["rourow"]);
    }
}
