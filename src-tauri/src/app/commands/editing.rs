use super::{error_text, run_database_task};
use crate::app::AppRuntime;
use crate::db::{
    MutableRowState, PromptChanges, PromptEdit, PromptEditWithHistory, RowSelection,
    SinglePromptEditResult,
};
use tauri::{Manager, State};

#[tauri::command]
pub(crate) fn set_artist_representative(
    row_id: i64,
    artists: String,
    enabled: bool,
    expected_representative_id: Option<i64>,
    runtime: State<'_, AppRuntime>,
) -> Result<crate::db::ArtistRepresentativeResult, String> {
    runtime
        .set_artist_representative(row_id, &artists, enabled, expected_representative_id)
        .map_err(error_text)
}

#[tauri::command]
pub(crate) fn set_favorite(
    row_id: i64,
    favorite: bool,
    runtime: State<'_, AppRuntime>,
) -> Result<u64, String> {
    runtime.set_favorite(row_id, favorite).map_err(error_text)
}

#[tauri::command]
pub(crate) async fn set_selection_favorite(
    selection: RowSelection,
    favorite: bool,
    app: tauri::AppHandle,
) -> Result<u64, String> {
    run_database_task(app, move |runtime| {
        runtime.set_selection_favorite(&selection, favorite)
    })
    .await
}

#[tauri::command]
pub(crate) fn update_positive_prompt(
    row_id: i64,
    new_prompt: String,
    runtime: State<'_, AppRuntime>,
) -> Result<SinglePromptEditResult, String> {
    runtime
        .update_positive_prompt(row_id, &new_prompt)
        .map_err(error_text)
}

#[tauri::command]
pub(crate) fn update_negative_prompt(
    row_id: i64,
    new_prompt: String,
    runtime: State<'_, AppRuntime>,
) -> Result<u64, String> {
    runtime
        .update_negative_prompt(row_id, &new_prompt)
        .map_err(error_text)
}

#[tauri::command]
pub(crate) fn restore_mutable_row_states(
    states: Vec<MutableRowState>,
    runtime: State<'_, AppRuntime>,
) -> Result<u64, String> {
    runtime
        .restore_mutable_row_states(&states)
        .map_err(error_text)
}

#[tauri::command]
pub(crate) fn update_note(
    row_id: i64,
    note: String,
    runtime: State<'_, AppRuntime>,
) -> Result<u64, String> {
    runtime.update_note(row_id, &note).map_err(error_text)
}

#[tauri::command]
pub(crate) fn update_character_prompt(
    row_id: i64,
    new_prompt: String,
    runtime: State<'_, AppRuntime>,
) -> Result<SinglePromptEditResult, String> {
    runtime
        .update_character_prompt(row_id, &new_prompt)
        .map_err(error_text)
}

async fn edit_prompts(
    app: tauri::AppHandle,
    selection: RowSelection,
    edit: PromptEdit,
) -> Result<PromptEditWithHistory, String> {
    tauri::async_runtime::spawn_blocking(move || {
        app.state::<AppRuntime>()
            .edit_prompts_with_history(&selection, edit)
            .map_err(error_text)
    })
    .await
    .map_err(|error| format!("批量编辑提示词中断（{error}）"))?
}

#[tauri::command]
pub(crate) async fn find_replace_prompt(
    selection: RowSelection,
    find: String,
    replace: String,
    app: tauri::AppHandle,
) -> Result<PromptEditWithHistory, String> {
    edit_prompts(app, selection, PromptEdit::Replace { find, replace }).await
}

#[tauri::command]
pub(crate) async fn prepend_artist(
    selection: RowSelection,
    artist_name: String,
    app: tauri::AppHandle,
) -> Result<PromptEditWithHistory, String> {
    edit_prompts(app, selection, PromptEdit::PrefixArtist { artist_name }).await
}

#[tauri::command]
pub(crate) async fn apply_prompt_changes(
    changes: PromptChanges,
    reverse: bool,
    app: tauri::AppHandle,
) -> Result<u64, String> {
    tauri::async_runtime::spawn_blocking(move || {
        app.state::<AppRuntime>()
            .apply_prompt_changes(&changes, reverse)
            .map_err(error_text)
    })
    .await
    .map_err(|error| format!("恢复提示词中断（{error}）"))?
}
