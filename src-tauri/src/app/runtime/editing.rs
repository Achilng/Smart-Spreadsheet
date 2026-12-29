use super::{AppRuntime, AppRuntimeError};
use crate::db::{MutableRowState, PromptChanges, PromptEdit, PromptEditWithHistory, RowSelection};

impl AppRuntime {
    pub(crate) fn set_artist_representative(
        &self,
        row_id: i64,
        artists: &str,
        enabled: bool,
        expected_representative_id: Option<i64>,
    ) -> Result<crate::db::ArtistRepresentativeResult, AppRuntimeError> {
        self.with_database_mut(|db| {
            db.set_artist_representative(row_id, artists, enabled, expected_representative_id)
        })
    }

    pub(crate) fn set_favorite(&self, row_id: i64, favorite: bool) -> Result<u64, AppRuntimeError> {
        self.with_database_mut(|db| db.set_favorite(row_id, favorite))
    }

    pub(crate) fn set_selection_favorite(
        &self,
        selection: &RowSelection,
        favorite: bool,
    ) -> Result<u64, AppRuntimeError> {
        self.with_database_mut(|db| db.set_selection_favorite(selection, favorite))
    }

    pub(crate) fn restore_mutable_row_states(
        &self,
        states: &[MutableRowState],
    ) -> Result<u64, AppRuntimeError> {
        self.with_database_mut(|db| db.restore_mutable_row_states(states))
    }

    pub(crate) fn update_positive_prompt(
        &self,
        row_id: i64,
        new_prompt: &str,
    ) -> Result<crate::db::SinglePromptEditResult, AppRuntimeError> {
        self.with_database_mut(|db| db.update_positive_prompt(row_id, new_prompt))
    }

    pub(crate) fn update_negative_prompt(
        &self,
        row_id: i64,
        new_prompt: &str,
    ) -> Result<u64, AppRuntimeError> {
        self.with_database_mut(|db| db.update_negative_prompt(row_id, new_prompt))
    }

    pub(crate) fn update_note(&self, row_id: i64, note: &str) -> Result<u64, AppRuntimeError> {
        self.with_database_mut(|db| db.update_note(row_id, note))
    }

    pub(crate) fn update_character_prompt(
        &self,
        row_id: i64,
        new_prompt: &str,
    ) -> Result<crate::db::SinglePromptEditResult, AppRuntimeError> {
        self.with_database_mut(|db| db.update_character_prompt(row_id, new_prompt))
    }

    pub(crate) fn edit_prompts_with_history(
        &self,
        selection: &RowSelection,
        edit: PromptEdit,
    ) -> Result<PromptEditWithHistory, AppRuntimeError> {
        self.with_database_mut(|db| db.edit_prompts_with_history(selection, edit))
    }

    pub(crate) fn apply_prompt_changes(
        &self,
        changes: &PromptChanges,
        reverse: bool,
    ) -> Result<u64, AppRuntimeError> {
        self.with_database_mut(|db| db.apply_prompt_changes(changes, reverse))
    }
}
