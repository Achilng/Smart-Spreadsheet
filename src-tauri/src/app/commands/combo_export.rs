//! 组合导出 JSON：读取参与配对的图片、保存分组 / TAG 绑定、写出文件。
use std::path::PathBuf;

use tauri::State;

use crate::app::AppRuntime;
use crate::db::RowSelection;
use crate::db::combo_export::{ComboBinding, ComboSources};
use crate::storage::ComboExportItem;

#[tauri::command]
pub(crate) async fn combo_export_sources(
    selection: RowSelection,
    app: tauri::AppHandle,
) -> Result<ComboSources, String> {
    use tauri::Manager;
    tauri::async_runtime::spawn_blocking(move || {
        app.state::<AppRuntime>()
            .agent_db(false, |db| db.combo_export_sources(&selection))
    })
    .await
    .map_err(|error| format!("读取图片任务异常中止: {error}"))?
}

#[tauri::command]
pub(crate) fn get_combo_export_bindings(runtime: State<'_, AppRuntime>) -> Result<Vec<ComboBinding>, String> {
    runtime.agent_db(false, |db| db.combo_export_bindings())
}

#[tauri::command]
pub(crate) fn set_combo_export_bindings(
    bindings: Vec<ComboBinding>,
    runtime: State<'_, AppRuntime>,
) -> Result<Vec<ComboBinding>, String> {
    runtime.agent_db(false, |db| {
        db.set_combo_export_bindings(&bindings)?;
        db.combo_export_bindings()
    })
}

#[tauri::command]
pub(crate) async fn export_combo_json(path: String, items: Vec<ComboExportItem>) -> Result<usize, String> {
    tauri::async_runtime::spawn_blocking(move || {
        crate::storage::export_combo_zhihuiji_json(&PathBuf::from(path), &items)
    })
    .await
    .map_err(|error| format!("导出任务异常中止: {error}"))?
}

#[tauri::command]
pub(crate) async fn export_style_test_json(path: String, task: serde_json::Value) -> Result<usize, String> {
    tauri::async_runtime::spawn_blocking(move || {
        if !path.to_ascii_lowercase().ends_with(".json") {
            return Err("测试任务文件必须以 .json 结尾".to_owned());
        }
        let items = task.get("items").and_then(serde_json::Value::as_array)
            .ok_or_else(|| "测试任务格式无效：没有测试项目".to_owned())?;
        if items.is_empty() { return Err("至少选择一组测试项目".to_owned()); }
        let bytes = serde_json::to_vec_pretty(&task).map_err(|e| format!("测试任务编码失败：{e}"))?;
        if bytes.len() > 64 * 1024 * 1024 { return Err("任务超过 64 MB，请分批导出".to_owned()); }
        crate::fsx::write_output_file(&PathBuf::from(&path), &bytes)
            .map_err(|e| format!("写入测试任务失败：{e}"))?;
        Ok(items.len())
    })
    .await
    .map_err(|error| format!("导出任务异常中止: {error}"))?
}
