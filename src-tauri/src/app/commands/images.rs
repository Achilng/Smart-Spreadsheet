use super::error_text;
use crate::app::AppRuntime;
use crate::images::{ImageChunk, ImageChunks, ImageData, ImageVariant};
use crate::storage::SimilarImageMatch;
use std::path::PathBuf;
use std::sync::Mutex;
use std::time::Duration;
use tauri::Manager;
use tauri::ipc::Response;

#[cfg(windows)]
mod shared_buffer;

#[tauri::command]
pub(crate) async fn memory_pressure(app: tauri::AppHandle, include_display: Option<bool>) -> serde_json::Value {
    let (capacity, display) = app.state::<AppRuntime>().memory_pressure();
    if include_display == Some(true) {
        serde_json::json!({ "capacity": capacity, "display": display })
    } else {
        serde_json::json!(capacity)
    }
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RowCharacterPrompts {
    character_prompt: String,
    characters: Vec<crate::pipeline::CharacterPrompt>,
}

#[tauri::command]
pub(crate) async fn get_row_character_prompts(
    row_id: i64,
    runtime: tauri::State<'_, AppRuntime>,
) -> Result<RowCharacterPrompts, String> {
    // Capture the library before dispatch so a library switch cannot redirect this read.
    let directory = runtime.image_directory().map_err(error_text)?;
    tauri::async_runtime::spawn_blocking(move || {
        let locator = directory.open_database().map_err(error_text)?
            .row_image_locator(row_id).map_err(error_text)?;
        let path = crate::storage::resolve_image_source(&directory, &locator)
            .ok_or_else(|| "原图和库内副本均不可用".to_string())?;
        let read = crate::pipeline::read_metadata::read_novelai_metadata(&path, None);
        if read.is_unreadable() {
            return Err(read.warnings.join("；"));
        }
        Ok(RowCharacterPrompts {
            character_prompt: crate::pipeline::parse_novelai_metadata(&read.chunks).character_prompt,
            characters: crate::pipeline::character_prompts(&read.chunks),
        })
    }).await.map_err(error_text)?
}

#[tauri::command]
pub(crate) async fn get_multi_thumbnails(
    ids: Vec<i64>,
    edge: u32,
    app: tauri::AppHandle,
) -> Result<Response, String> {
    let variant = match edge {
        48 => ImageVariant::Overview,
        96 => ImageVariant::Compact,
        _ => return Err("不支持的缩略图尺寸".into()),
    };
    if ids.is_empty() || ids.len() > 6 || ids.iter().any(|id| *id <= 0) {
        return Err("无效的缩略图列表".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        app.state::<AppRuntime>()
            .multi_thumbnails(&ids, variant)
            .map(Response::new)
            .map_err(error_text)
    })
    .await
    .map_err(error_text)?
}

#[tauri::command]
pub(crate) async fn get_row_thumbnail(
    row_id: i64,
    app: tauri::AppHandle,
) -> Result<Response, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let runtime = app.state::<AppRuntime>();
        runtime
            .row_thumbnail(row_id)
            .map(Response::new)
            .map_err(error_text)
    })
    .await
    .map_err(|e| format!("缩略图加载异常: {e}"))?
}

#[tauri::command]
pub(crate) async fn get_row_gallery_preview(
    row_id: i64,
    supports_chunks: Option<bool>,
    webview: tauri::Webview,
) -> Result<Response, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let runtime = webview.state::<AppRuntime>();
        let data = if supports_chunks == Some(true) {
            runtime.preview_data(row_id, ImageVariant::GalleryPreview)
        } else {
            runtime.row_gallery_preview(row_id).map(ImageData::Bytes)
        };
        Ok(ImageResource::response(&webview, data.map_err(error_text)?, "画廊高清图"))
    })
    .await
    .map_err(|e| format!("画廊高清图加载异常: {e}"))?
}

#[tauri::command]
pub(crate) async fn get_row_preview(
    row_id: i64,
    supports_chunks: Option<bool>,
    webview: tauri::Webview,
) -> Result<Response, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let runtime = webview.state::<AppRuntime>();
        let data = if supports_chunks == Some(true) {
            runtime.preview_data(row_id, ImageVariant::Preview)
        } else {
            runtime.row_preview(row_id).map(ImageData::Bytes)
        };
        Ok(ImageResource::response(&webview, data.map_err(error_text)?, "预览图"))
    })
    .await
    .map_err(|e| format!("预览图加载异常: {e}"))?
}

pub(in crate::app) fn image_bytes_response(
    webview: &tauri::Webview,
    bytes: Vec<u8>,
    supports_chunks: Option<bool>,
    label: &'static str,
) -> Response {
    if supports_chunks != Some(true) {
        return Response::new(bytes);
    }
    ImageResource::response(webview, ImageData::from_preview(bytes), label)
}

struct ImageResource {
    chunks: Mutex<ImageChunks>,
    label: &'static str,
    progress: tokio::sync::watch::Sender<()>,
}

impl ImageResource {
    fn response(webview: &tauri::Webview, data: ImageData, label: &'static str) -> Response {
        let chunks = match data {
            ImageData::Bytes(bytes) => return Response::new(bytes),
            ImageData::Chunks(chunks) => chunks,
        };
        let transfer = ImageTransfer::register(webview, chunks, label);
        Response::new(serde_json::json!(transfer).to_string())
    }
}

#[derive(serde::Serialize)]
pub(in crate::app) struct ImageTransfer {
    rid: tauri::ResourceId,
    size: u64,
}

impl ImageTransfer {
    pub(in crate::app) fn register(
        webview: &tauri::Webview,
        chunks: ImageChunks,
        label: &'static str,
    ) -> Self {
        let size = chunks.size();
        let (progress, mut activity) = tokio::sync::watch::channel(());
        let rid = webview.resources_table().add(ImageResource { chunks: Mutex::new(chunks), label, progress });
        // 页面刷新后 JS 可能无法关闭资源。每次传输仅一个闲置计时任务，正常关闭立即退出。
        let webview = webview.clone();
        tauri::async_runtime::spawn(async move {
            loop {
                match tokio::time::timeout(Duration::from_secs(60), activity.changed()).await {
                    Ok(Ok(())) => continue,
                    Ok(Err(_)) => break,
                    Err(_) => {
                        let mut table = webview.resources_table();
                        let Ok(source) = table.get::<ImageResource>(rid) else { break };
                        if source.chunks.try_lock().is_err() {
                            continue;
                        }
                        let _ = table.take::<ImageResource>(rid);
                        break;
                    }
                }
            }
        });
        Self { rid, size }
    }
}

impl tauri::Resource for ImageResource {}

#[tauri::command]
pub(crate) async fn get_row_original(
    row_id: i64,
    supports_chunks: Option<bool>,
    webview: tauri::Webview,
) -> Result<Response, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let runtime = webview.state::<AppRuntime>();
        if supports_chunks != Some(true) {
            return runtime.row_original(row_id).map(Response::new).map_err(error_text);
        }
        let data = runtime.original_data(row_id).map_err(error_text)?;
        Ok(ImageResource::response(&webview, data, "原图"))
    })
    .await
    .map_err(|e| format!("原图加载异常: {e}"))?
}

#[tauri::command]
pub(crate) async fn read_image_chunk(
    rid: tauri::ResourceId,
    offset: u64,
    shared_key: Option<String>,
    webview: tauri::Webview,
) -> Result<Response, String> {
    let source = webview.resources_table().get::<ImageResource>(rid).map_err(error_text)?;
    let label = source.label;
    let limit = if cfg!(windows) && shared_key.is_some() { 4 * 1024 * 1024 } else { 1024 * 1024 };
    let result = tauri::async_runtime::spawn_blocking(move || {
        let mut chunks = source.chunks.lock().map_err(|_| error_text(super::AppRuntimeError::StatePoisoned))?;
        let chunk = chunks.read_chunk(offset, limit).map_err(|error| error_text(super::AppRuntimeError::Image(error)))?;
        let _ = source.progress.send(());
        Ok((chunk, chunks.finished()))
    })
    .await
    .unwrap_or_else(|error| Err(format!("{label}加载异常: {error}")));
    if !matches!(&result, Ok((_, false))) {
        let _ = webview.resources_table().take::<ImageResource>(rid);
    }
    match result?.0 {
        ImageChunk::Bytes(bytes) => {
            #[cfg(windows)]
            if let Some(key) = shared_key {
                return shared_buffer::response(&webview, key, bytes).await;
            }
            #[cfg(not(windows))]
            drop(shared_key);
            Ok(Response::new(bytes))
        }
        ImageChunk::Restart(size) => Ok(Response::new(serde_json::json!({ "restartSize": size }).to_string())),
    }
}

/// 以图搜图：选择一张图片，返回库中相似的行。
#[tauri::command]
pub(crate) async fn search_similar_images(
    path: String,
    threshold: u32,
    app: tauri::AppHandle,
) -> Result<Vec<SimilarImageMatch>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let runtime = app.state::<AppRuntime>();
        runtime
            .search_similar_images(PathBuf::from(path), threshold)
            .map_err(error_text)
    })
    .await
    .map_err(|error| format!("以图搜图任务异常中止: {error}"))?
}

/// 行图片的 vibe 引用数：读取导入/升级时建立的元数据索引。
#[tauri::command]
pub(crate) async fn get_row_vibe_status(
    row_id: i64,
    app: tauri::AppHandle,
) -> Result<Option<u32>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        app.state::<AppRuntime>()
            .row_vibe_reference_count(row_id)
            .map_err(|error| match error {
                super::AppRuntimeError::Database(error) => error_text(error),
                super::AppRuntimeError::Storage(error) => error_text(error),
                error => error_text(error),
            })
    })
    .await
    .map_err(|e| format!("vibe 状态读取异常: {e}"))?
}
