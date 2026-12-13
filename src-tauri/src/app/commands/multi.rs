use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use tauri::{Emitter, Manager, State, ipc::Response};

use super::error_text;
use crate::app::AppRuntime;
use crate::db::{RowSelection, multi};

#[derive(Default)]
pub(crate) struct SnapshotRequest(Mutex<Option<(String, Arc<AtomicBool>)>>);

impl SnapshotRequest {
    fn start(&self, request_id: &str) -> Result<Arc<AtomicBool>, String> {
        let mut current = self.0.lock().map_err(error_text)?;
        let cancel = Arc::new(AtomicBool::new(false));
        if let Some((_, previous)) = current.replace((request_id.to_owned(), cancel.clone())) {
            previous.store(true, Ordering::Relaxed);
        }
        Ok(cancel)
    }

    pub(crate) fn cancel(&self, request_id: Option<&str>) {
        if let Ok(mut current) = self.0.lock()
            && let Some((id, cancel)) = current.as_ref()
            && request_id.is_none_or(|target| id == target)
        {
            cancel.store(true, Ordering::Relaxed);
            *current = None;
        }
    }
}

#[tauri::command]
pub(crate) fn multi_cancel(request_id: String, request: State<'_, SnapshotRequest>) {
    request.cancel(Some(&request_id));
}

#[tauri::command]
pub(crate) async fn multi_snapshot(
    selection: RowSelection,
    request_id: String,
    app: tauri::AppHandle,
) -> Result<Response, String> {
    let cancel = app.state::<SnapshotRequest>().start(&request_id)?;
    tauri::async_runtime::spawn_blocking(move || {
        let path = app
            .state::<AppRuntime>()
            .active_directory()
            .map_err(error_text)?
            .database_path();
        let progress = |done: usize, total: usize| {
            let _ = app.emit_to(
                "multi",
                "multi://progress",
                serde_json::json!({ "requestId": request_id, "done": done, "total": total }),
            );
        };
        progress(0, 0);
        let result = multi::snapshot(&path, &selection, cancel.clone(), progress);
        if cancel.load(Ordering::Relaxed) {
            return Err("已取消读取图片".into());
        }
        let json = serde_json::to_string(&result.map_err(error_text)?).map_err(error_text)?;
        if cancel.load(Ordering::Relaxed) {
            return Err("已取消读取图片".into());
        }
        Ok(Response::new(json))
    })
    .await
    .map_err(error_text)?
}
