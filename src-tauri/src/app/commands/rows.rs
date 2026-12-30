use super::dto::RowPageDto;
use super::{error_text, run_database_task};
use crate::app::AppRuntime;
use crate::db::{RowQuery, RowRecord, RowSelection, SortMode};
use tauri::Manager;

#[tauri::command]
pub(crate) async fn query_rows(
    query: RowQuery,
    sort: Option<SortMode>,
    app: tauri::AppHandle,
) -> Result<RowPageDto, String> {
    tauri::async_runtime::spawn_blocking(move || {
        app.state::<AppRuntime>()
            .query_rows_sorted(&query, sort.unwrap_or_default())
            .map(RowPageDto::from)
            .map_err(error_text)
    })
    .await
    .map_err(|error| format!("搜索任务异常中止: {error}"))?
}

#[tauri::command]
pub(crate) async fn get_rows_by_ids(
    row_ids: Vec<i64>,
    app: tauri::AppHandle,
) -> Result<Vec<RowRecord>, String> {
    run_database_task(app, move |runtime| runtime.get_rows_by_ids(&row_ids)).await
}

#[tauri::command]
pub(crate) async fn bookmark_position(
    query: RowQuery,
    sort: SortMode,
    mode: crate::db::DedupeMode,
    album_key: Option<String>,
    ids: Vec<i64>,
    app: tauri::AppHandle,
) -> Result<Option<(i64, i64)>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        app.state::<AppRuntime>()
            .bookmark_position(&query, sort, mode, album_key.as_deref(), &ids)
            .map_err(error_text)
    })
    .await
    .map_err(|error| format!("书签定位中止: {error}"))?
}

#[tauri::command]
pub(crate) async fn get_row_index(
    row_id: i64,
    sort: Option<SortMode>,
    app: tauri::AppHandle,
) -> Result<u64, String> {
    run_database_task(app, move |runtime| {
        runtime.row_index_by_id_sorted(row_id, sort.unwrap_or_default())
    })
    .await
}

#[tauri::command]
pub(crate) async fn count_selected_rows(
    selection: RowSelection,
    app: tauri::AppHandle,
) -> Result<u64, String> {
    run_database_task(app, move |runtime| runtime.count_selected_rows(&selection)).await
}

#[tauri::command]
pub(crate) async fn selected_row_ids(
    selection: RowSelection,
    app: tauri::AppHandle,
) -> Result<Vec<i64>, String> {
    run_database_task(app, move |runtime| runtime.selected_row_ids(&selection)).await
}
