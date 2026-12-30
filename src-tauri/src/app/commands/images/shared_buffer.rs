use tauri::Manager;
use webview2_com::Microsoft::Web::WebView2::Win32::{
    COREWEBVIEW2_SHARED_BUFFER_ACCESS_READ_ONLY, ICoreWebView2_17, ICoreWebView2Environment12,
};
use windows_core::{HSTRING, Interface, PWSTR};

use super::{Response, error_text};

pub(super) async fn response(
    webview: &tauri::Webview,
    key: String,
    bytes: Vec<u8>,
) -> Result<Response, String> {
    let trusted = if tauri::is_dev() {
        webview.config().build.dev_url.clone()
    } else {
        tauri::Url::parse("http://tauri.localhost").ok()
    };
    let (tx, rx) = tokio::sync::oneshot::channel();
    webview.with_webview(move |view| {
        let sent = trusted.is_some_and(|url| post(view, &url, &key, &bytes).is_some());
        let response = if sent {
            Response::new(serde_json::json!({ "shared": bytes.len() }).to_string())
        } else {
            Response::new(bytes)
        };
        let _ = tx.send(response);
    }).map_err(error_text)?;
    rx.await.map_err(error_text)
}

fn post(view: tauri::webview::PlatformWebview, trusted: &tauri::Url, key: &str, bytes: &[u8]) -> Option<()> {
    let env = view.environment().cast::<ICoreWebView2Environment12>().ok()?;
    // WebView2 的 COM 接口只能在窗口线程调用。派发后可能发生了导航，在传输前再次确认来源。
    unsafe {
        let core = view.controller().CoreWebView2().ok()?.cast::<ICoreWebView2_17>().ok()?;
        let mut raw = PWSTR::null();
        core.Source(&mut raw).ok()?;
        let current = tauri::Url::parse(&webview2_com::take_pwstr(raw)).ok()?;
        if current.origin() != trusted.origin() {
            return None;
        }
        let buffer = env.CreateSharedBuffer(bytes.len() as u64).ok()?;
        let mut dst = std::ptr::null_mut();
        buffer.Buffer(&mut dst).ok()?;
        if dst.is_null() {
            return None;
        }
        // 新建的映射恰好能放下这一块，未与源重叠，且复制完成前对 JS 不可见。
        std::ptr::copy_nonoverlapping(bytes.as_ptr(), dst, bytes.len());
        let data = HSTRING::from(serde_json::json!({ "smartImage": key }).to_string());
        let sent = core.PostSharedBufferToScript(&buffer, COREWEBVIEW2_SHARED_BUFFER_ACCESS_READ_ONLY, &data);
        let _ = buffer.Close();
        sent.ok()
    }
}
