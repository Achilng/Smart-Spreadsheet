use sha2::{Digest, Sha256};

fn main() {
    // 图标单独更新时也要重新生成 Windows 可执行文件中的资源。
    println!("cargo:rerun-if-changed=icons");
    let icon = std::fs::read("icons/icon.ico").expect("无法读取 Windows 应用图标");
    println!("cargo:rustc-env=APP_ICON_SHA256={:x}", Sha256::digest(icon));
    tauri_build::build()
}
