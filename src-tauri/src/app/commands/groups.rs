use super::dto::RowPageDto;
use super::error_text;
use crate::app::AppRuntime;
use crate::db::{
    DedupeMode, GroupChanges, GroupEdit, GroupSummary, RowQuery, RowSelection, SortMode,
};
use tauri::{Manager, State};

#[tauri::command]
pub(crate) fn create_group(
    name: String,
    runtime: State<'_, AppRuntime>,
) -> Result<GroupSummary, String> {
    runtime.create_group(&name).map_err(error_text)
}

#[tauri::command]
pub(crate) fn rename_group(
    group_id: i64,
    new_name: String,
    runtime: State<'_, AppRuntime>,
) -> Result<GroupSummary, String> {
    runtime
        .rename_group(group_id, &new_name)
        .map_err(error_text)
}

#[tauri::command]
pub(crate) fn delete_group(group_id: i64, runtime: State<'_, AppRuntime>) -> Result<bool, String> {
    runtime.delete_group(group_id).map_err(error_text)
}

#[tauri::command]
pub(crate) fn delete_empty_groups(runtime: State<'_, AppRuntime>) -> Result<u64, String> {
    runtime.delete_empty_groups().map_err(error_text)
}

#[tauri::command]
pub(crate) async fn list_groups(app: tauri::AppHandle) -> Result<Vec<GroupSummary>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        app.state::<AppRuntime>().list_groups().map_err(error_text)
    })
    .await
    .map_err(|error| format!("读取任务异常中止: {error}"))?
}

#[tauri::command]
pub(crate) async fn edit_group_membership(
    edit: GroupEdit,
    target_group_id: Option<i64>,
    app: tauri::AppHandle,
) -> Result<GroupChanges, String> {
    tauri::async_runtime::spawn_blocking(move || {
        app.state::<AppRuntime>()
            .edit_group_membership(&edit, target_group_id)
            .map_err(error_text)
    })
    .await
    .map_err(error_text)?
}

#[tauri::command]
pub(crate) async fn apply_group_changes(
    changes: GroupChanges,
    reverse: bool,
    app: tauri::AppHandle,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        app.state::<AppRuntime>()
            .apply_group_changes(&changes, reverse)
            .map_err(error_text)
    })
    .await
    .map_err(error_text)?
}

#[tauri::command]
pub(crate) fn assign_rows_to_group(
    selection: RowSelection,
    group_id: i64,
    runtime: State<'_, AppRuntime>,
) -> Result<u64, String> {
    runtime
        .assign_rows_to_group(&selection, group_id)
        .map_err(error_text)
}

#[tauri::command]
pub(crate) fn ungroup_rows(
    selection: RowSelection,
    runtime: State<'_, AppRuntime>,
) -> Result<u64, String> {
    runtime.ungroup_rows(&selection).map_err(error_text)
}

#[tauri::command]
pub(crate) fn restore_group(
    group: GroupSummary,
    runtime: State<'_, AppRuntime>,
) -> Result<GroupSummary, String> {
    runtime.restore_group(&group).map_err(error_text)
}

#[tauri::command]
pub(crate) async fn filtered_group_counts(query: RowQuery, app: tauri::AppHandle) -> Result<Vec<(Option<i64>, u64)>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        app.state::<AppRuntime>().filtered_group_counts(&query).map_err(error_text)
    }).await.map_err(|error| format!("读取任务异常中止: {error}"))?
}

#[tauri::command]
pub(crate) async fn album_covers(
    query: RowQuery,
    mode: DedupeMode,
    keys: Vec<String>,
    sort: SortMode,
    app: tauri::AppHandle,
) -> Result<Vec<Vec<(i64, bool)>>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        app.state::<AppRuntime>().album_covers(&query, mode, &keys, sort).map_err(error_text)
    }).await.map_err(error_text)?
}

#[tauri::command]
pub(crate) async fn get_group_members(
    group_id: Option<i64>,
    offset: u64,
    limit: u32,
    sort: Option<SortMode>,
    query: Option<RowQuery>,
    app: tauri::AppHandle,
) -> Result<RowPageDto, String> {
    tauri::async_runtime::spawn_blocking(move || {
        app.state::<AppRuntime>()
            .get_group_members(group_id, offset, limit, sort.unwrap_or_default(), query.as_ref())
            .map(RowPageDto::from)
            .map_err(error_text)
    })
    .await
    .map_err(|error| format!("读取任务异常中止: {error}"))?
}
