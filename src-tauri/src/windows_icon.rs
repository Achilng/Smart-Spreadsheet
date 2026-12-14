//! 安装器会原地替换 EXE，资源管理器可能继续使用同一路径的旧图标。

use std::ffi::OsString;
use std::fs::{self, OpenOptions};
use std::io::{self, Read, Seek, Write};
use std::os::windows::ffi::{OsStrExt, OsStringExt};
use std::path::{Path, PathBuf};
use std::ptr::{null, null_mut};
use windows_sys::Win32::Foundation::MAX_PATH;
use windows_sys::Win32::System::Com::{COINIT_APARTMENTTHREADED, CoInitializeEx, CoUninitialize};
use windows_sys::Win32::UI::Shell::{
    CSIDL_DESKTOPDIRECTORY, CSIDL_FLAG_DONT_VERIFY, CSIDL_PROGRAMS, SHCNE_UPDATEITEM,
    SHCNF_FLUSHNOWAIT, SHCNF_PATHW, SHChangeNotify, SHFILEINFOW, SHGFI_SYSICONINDEX,
    SHGetFileInfoW, SHGetFolderPathW, SHUpdateImageW,
};

pub(super) fn refresh_if_changed(local_dir: &Path, product_name: &str) -> io::Result<()> {
    const HASH: &str = env!("APP_ICON_SHA256");
    fs::create_dir_all(local_dir)?;
    let mut marker = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(local_dir.join("windows-icon.sha256"))?;
    // 同时打开多个实例时，只让一个实例发送通知。
    match marker.try_lock() {
        Ok(()) => {}
        Err(std::fs::TryLockError::WouldBlock) => return Ok(()),
        Err(std::fs::TryLockError::Error(error)) => return Err(error),
    }
    let mut previous = [0; 64];
    if marker.read_exact(&mut previous).is_ok() && previous == HASH.as_bytes() {
        return Ok(());
    }

    let exe = std::env::current_exe()?;
    // SHGetFileInfoW 要求当前线程已初始化 COM，包括返回 S_FALSE 的情况也要配对释放。
    let hr = unsafe { CoInitializeEx(null(), COINIT_APARTMENTTHREADED as u32) };
    if hr < 0 {
        return Err(io::Error::other(format!("COM 初始化失败：{hr:#x}")));
    }
    let result = refresh_shell(&exe, product_name);
    unsafe { CoUninitialize() };
    result?;

    marker.rewind()?;
    marker.write_all(HASH.as_bytes())?;
    marker.set_len(HASH.len() as u64)
}

fn refresh_shell(exe: &Path, product_name: &str) -> io::Result<()> {
    let path = wide(exe);
    let mut info = SHFILEINFOW::default();
    // 仅取系统图像列表索引，不申请图标句柄，也不清空其他应用的缓存。
    let list = unsafe {
        SHGetFileInfoW(
            path.as_ptr(),
            0,
            &mut info,
            size_of::<SHFILEINFOW>() as u32,
            SHGFI_SYSICONINDEX,
        )
    };
    if list == 0 {
        return Err(io::Error::other("无法获取应用的系统图标索引"));
    }
    unsafe { SHUpdateImageW(path.as_ptr(), 0, 0, info.iIcon) };
    notify_item(&path);

    for folder in [CSIDL_DESKTOPDIRECTORY, CSIDL_PROGRAMS] {
        let mut buf = [0; MAX_PATH as usize];
        let hr = unsafe {
            SHGetFolderPathW(
                null_mut(),
                (folder | CSIDL_FLAG_DONT_VERIFY) as i32,
                null_mut(),
                0,
                buf.as_mut_ptr(),
            )
        };
        if hr == 0 {
            let len = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
            let dir = PathBuf::from(OsString::from_wide(&buf[..len]));
            // 只通知路径变动，不创建、改写或恢复用户移除的快捷方式。
            notify_item(&wide(&dir.join(format!("{product_name}.lnk"))));
        }
    }
    Ok(())
}

fn wide(path: &Path) -> Vec<u16> {
    path.as_os_str().encode_wide().chain([0]).collect()
}

fn notify_item(path: &[u16]) {
    unsafe {
        SHChangeNotify(
            SHCNE_UPDATEITEM as i32,
            SHCNF_PATHW | SHCNF_FLUSHNOWAIT,
            path.as_ptr().cast(),
            null(),
        );
    }
}
