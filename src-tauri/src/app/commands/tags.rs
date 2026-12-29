use super::{error_text, run_database_task};
use crate::app::AppRuntime;
use crate::db::{
    RowSelection, TagChanges, TagEditResult, TagMutationResult, TagSelectionSummary, TagSummary,
};
use tauri::{Manager, State};

#[tauri::command]
pub(crate) async fn edit_selection_tags(
    selection: RowSelection,
    add: Vec<String>,
    remove: Vec<String>,
    app: tauri::AppHandle,
) -> Result<TagEditResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        app.state::<AppRuntime>()
            .edit_selection_tags(&selection, &add, &remove)
            .map_err(error_text)
    })
    .await
    .map_err(|error| format!("标签修改任务异常：{error}"))?
}

#[tauri::command]
pub(crate) async fn apply_tag_changes(
    changes: TagChanges,
    reverse: bool,
    app: tauri::AppHandle,
) -> Result<usize, String> {
    tauri::async_runtime::spawn_blocking(move || {
        app.state::<AppRuntime>()
            .apply_tag_changes(&changes, reverse)
            .map_err(error_text)
    })
    .await
    .map_err(|error| format!("标签恢复任务异常：{error}"))?
}

#[tauri::command]
pub(crate) async fn list_tags(app: tauri::AppHandle) -> Result<Vec<TagSummary>, String> {
    run_database_task(app, AppRuntime::list_tags).await
}

#[tauri::command]
pub(crate) fn create_tag(name: String, runtime: State<'_, AppRuntime>) -> Result<bool, String> {
    runtime.create_tag(&name).map_err(error_text)
}

#[tauri::command]
pub(crate) async fn delete_tag(name: String, app: tauri::AppHandle) -> Result<bool, String> {
    run_database_task(app, move |runtime| runtime.delete_tag(&name)).await
}

#[tauri::command]
pub(crate) fn rename_tag(
    old_name: String,
    new_name: String,
    runtime: State<'_, AppRuntime>,
) -> Result<bool, String> {
    runtime.rename_tag(&old_name, &new_name).map_err(error_text)
}

#[tauri::command]
pub(crate) async fn get_recent_tags(app: tauri::AppHandle) -> Result<String, String> {
    run_database_task(app, AppRuntime::get_recent_tags).await
}

#[tauri::command]
pub(crate) fn set_recent_tags(json: String, runtime: State<'_, AppRuntime>) -> Result<(), String> {
    runtime.set_recent_tags(&json).map_err(error_text)
}

#[tauri::command]
pub(crate) async fn list_selection_tags(
    selection: RowSelection,
    app: tauri::AppHandle,
) -> Result<Vec<TagSelectionSummary>, String> {
    run_database_task(app, move |runtime| runtime.list_selection_tags(&selection)).await
}

#[tauri::command]
pub(crate) fn add_tags_to_selection(
    selection: RowSelection,
    tags: Vec<String>,
    runtime: State<'_, AppRuntime>,
) -> Result<TagMutationResult, String> {
    runtime
        .add_tags_to_selection(&selection, &tags)
        .map_err(error_text)
}

#[tauri::command]
pub(crate) fn remove_tags_from_selection(
    selection: RowSelection,
    tags: Vec<String>,
    runtime: State<'_, AppRuntime>,
) -> Result<TagMutationResult, String> {
    runtime
        .remove_tags_from_selection(&selection, &tags)
        .map_err(error_text)
}

#[tauri::command]
pub(crate) fn set_tags_for_row(
    row_id: i64,
    tags: Vec<String>,
    runtime: State<'_, AppRuntime>,
) -> Result<TagMutationResult, String> {
    runtime.set_tags_for_row(row_id, &tags).map_err(error_text)
}
