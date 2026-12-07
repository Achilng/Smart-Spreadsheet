use tauri::{AppHandle, Emitter, State};

use super::error_text;
use crate::app::AppRuntime;
use crate::db::ModelLabelCount;
use crate::db::negative_presets::NegativePreset;

/// 其它窗口（整理助手、工具箱）据此刷新登记的负面。
pub(crate) const CHANGED_EVENT: &str = "negative-presets://changed";

fn changed(app: &AppHandle) {
    let _ = app.emit(CHANGED_EVENT, ());
}

#[tauri::command]
pub(crate) fn list_negative_presets(runtime: State<'_, AppRuntime>) -> Result<Vec<NegativePreset>, String> {
    runtime.agent_db(false, |db| db.list_negative_presets())
}

#[tauri::command]
pub(crate) fn create_negative_preset(
    name: String,
    text: String,
    app: AppHandle,
    runtime: State<'_, AppRuntime>,
) -> Result<NegativePreset, String> {
    let preset = runtime.agent_db(true, |db| db.create_negative_preset(&name, &text))?;
    changed(&app);
    Ok(preset)
}

#[tauri::command]
pub(crate) fn update_negative_preset(
    id: i64,
    name: Option<String>,
    text: Option<String>,
    app: AppHandle,
    runtime: State<'_, AppRuntime>,
) -> Result<NegativePreset, String> {
    let preset = runtime.agent_db(true, |db| db.update_negative_preset(id, name.as_deref(), text.as_deref()))?;
    changed(&app);
    Ok(preset)
}

#[tauri::command]
pub(crate) fn delete_negative_preset(id: i64, app: AppHandle, runtime: State<'_, AppRuntime>) -> Result<NegativePreset, String> {
    let preset = runtime.agent_db(true, |db| db.delete_negative_preset(id))?;
    changed(&app);
    Ok(preset)
}

/// 主窗口撤销删除时把登记放回去。
#[tauri::command]
pub(crate) fn restore_negative_preset(
    preset: NegativePreset,
    app: AppHandle,
    runtime: State<'_, AppRuntime>,
) -> Result<NegativePreset, String> {
    let preset = runtime.agent_db(true, |db| db.restore_negative_preset(&preset))?;
    changed(&app);
    Ok(preset)
}

#[tauri::command]
pub(crate) fn list_model_labels(runtime: State<'_, AppRuntime>) -> Result<Vec<ModelLabelCount>, String> {
    runtime.agent_db(false, |db| db.model_label_counts().map_err(error_text))
}
