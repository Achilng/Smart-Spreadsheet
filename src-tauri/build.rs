fn main() {
    // 图标单独更新时也要重新生成 Windows 可执行文件中的资源。
    println!("cargo:rerun-if-changed=icons");
    tauri_build::build()
}
