//! Tauri IPC adapters, grouped by the operation they expose.
use super::runtime::{AppRuntime, AppRuntimeError};
use tauri::Manager;

pub(crate) mod agent;
pub(crate) mod artists;
pub(crate) mod style_extraction;
pub(crate) mod llm;
pub(crate) mod web_tools;
pub(crate) mod automation;
pub(crate) mod combo_export;
pub(crate) mod compare;
mod dto;
pub(crate) mod duplicates;
pub(crate) mod editing;
pub(crate) mod exports;
pub(crate) mod files;
pub(crate) mod groups;
pub(crate) mod images;
pub(crate) mod imports;
pub(crate) mod library;
pub(crate) mod maintenance;
pub(crate) mod multi;
pub(crate) mod negative_presets;
pub(crate) mod prompt_docs;
pub(crate) mod quick_edit;
pub(crate) mod rows;
pub(crate) mod tags;
#[cfg(test)]
mod tests;
pub(crate) mod windows;

fn error_text(error: impl std::fmt::Display) -> String {
    error.to_string()
}

fn spawn_database_task<T: Send + 'static>(
    app: tauri::AppHandle,
    task: impl FnOnce(&AppRuntime) -> Result<T, AppRuntimeError> + Send + 'static,
) -> tauri::async_runtime::JoinHandle<Result<T, String>> {
    tauri::async_runtime::spawn_blocking(move || {
        task(app.state::<AppRuntime>().inner()).map_err(error_text)
    })
}

async fn run_database_task<T: Send + 'static>(
    app: tauri::AppHandle,
    task: impl FnOnce(&AppRuntime) -> Result<T, AppRuntimeError> + Send + 'static,
) -> Result<T, String> {
    spawn_database_task(app, task)
        .await
        .map_err(|error| format!("数据库任务异常中止: {error}"))?
}
