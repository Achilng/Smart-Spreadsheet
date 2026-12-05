//! 原图文件编号：NTFS 给每个文件一个编号，同一个盘里移动、改名都不变。
//! 导入时记下编号，原图被移走后按编号向系统查询它现在的位置。
//!
//! 编号文本格式为 `卷序列号(8 位十六进制)-文件编号(16 位十六进制)`。
//! 非 Windows 平台、FAT32/exFAT 等不提供稳定编号的情况返回 None。

use std::path::{Path, PathBuf};

/// 读取文件的编号；读不到时返回 None（不影响导入）。
pub(crate) fn read_file_id(path: &Path) -> Option<String> {
    imp::read_file_id(path)
}

/// 按编号查找文件当前所在位置。回收站里的文件视为找不到。
pub(crate) fn locate_file_id(file_id: &str) -> Option<PathBuf> {
    let (volume, index) = parse_file_id(file_id)?;
    let path = imp::locate(volume, index)?;
    (!is_in_recycle_bin(&path) && path.is_file()).then_some(path)
}

fn parse_file_id(text: &str) -> Option<(u32, u64)> {
    let (volume, index) = text.trim().split_once('-')?;
    Some((
        u32::from_str_radix(volume, 16).ok()?,
        u64::from_str_radix(index, 16).ok()?,
    ))
}

#[cfg_attr(not(windows), allow(dead_code))]
fn format_file_id(volume: u32, index: u64) -> String {
    format!("{volume:08x}-{index:016x}")
}

fn is_in_recycle_bin(path: &Path) -> bool {
    path.components().any(|component| {
        component
            .as_os_str()
            .to_string_lossy()
            .eq_ignore_ascii_case("$RECYCLE.BIN")
    })
}

#[cfg(windows)]
mod imp {
    use super::format_file_id;
    use std::ffi::OsString;
    use std::fs::{File, OpenOptions};
    use std::os::windows::ffi::{OsStrExt, OsStringExt};
    use std::os::windows::fs::OpenOptionsExt;
    use std::os::windows::io::AsRawHandle;
    use std::path::{Path, PathBuf};
    use windows_sys::Win32::Foundation::{CloseHandle, HANDLE, INVALID_HANDLE_VALUE};
    use windows_sys::Win32::Storage::FileSystem::{
        BY_HANDLE_FILE_INFORMATION, FILE_FLAG_BACKUP_SEMANTICS, FILE_ID_DESCRIPTOR,
        FILE_ID_DESCRIPTOR_0, FILE_NAME_NORMALIZED, FILE_READ_ATTRIBUTES, FILE_SHARE_DELETE,
        FILE_SHARE_READ, FILE_SHARE_WRITE, FileIdType, GetDriveTypeW,
        GetFileInformationByHandle, GetFinalPathNameByHandleW, GetLogicalDrives, OpenFileById,
        VOLUME_NAME_DOS,
    };

    const DRIVE_REMOVABLE: u32 = 2;
    const DRIVE_FIXED: u32 = 3;
    const SHARE_ALL: u32 = FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE;

    /// 只要读属性权限，不锁文件，别的程序正在写也能读到编号。
    fn open_for_attributes(path: &Path, directory: bool) -> Option<File> {
        let mut options = OpenOptions::new();
        options.access_mode(FILE_READ_ATTRIBUTES).share_mode(SHARE_ALL);
        if directory {
            options.custom_flags(FILE_FLAG_BACKUP_SEMANTICS);
        }
        options.open(path).ok()
    }

    fn handle_information(handle: HANDLE) -> Option<BY_HANDLE_FILE_INFORMATION> {
        let mut information = BY_HANDLE_FILE_INFORMATION::default();
        // SAFETY: handle 在调用期间有效，information 是可写的输出缓冲。
        let ok = unsafe { GetFileInformationByHandle(handle, &mut information) };
        (ok != 0).then_some(information)
    }

    pub(super) fn read_file_id(path: &Path) -> Option<String> {
        let file = open_for_attributes(path, false)?;
        let information = handle_information(file.as_raw_handle() as HANDLE)?;
        let index =
            (u64::from(information.nFileIndexHigh) << 32) | u64::from(information.nFileIndexLow);
        // 0 和全 1 表示文件系统不提供有效编号。
        if index == 0 || index == u64::MAX {
            return None;
        }
        Some(format_file_id(information.dwVolumeSerialNumber, index))
    }

    /// 找到卷序列号对应的盘符根目录（只看本地硬盘和 U 盘，跳过光驱和网络盘）。
    fn volume_root(volume: u32) -> Option<(PathBuf, File)> {
        // SAFETY: 无参数的系统调用。
        let drives = unsafe { GetLogicalDrives() };
        for bit in 0..26_u32 {
            if drives & (1 << bit) == 0 {
                continue;
            }
            let letter = char::from(b'A' + bit as u8);
            let root = PathBuf::from(format!("{letter}:\\"));
            let wide: Vec<u16> = root.as_os_str().encode_wide().chain([0]).collect();
            // SAFETY: wide 以 0 结尾。
            let kind = unsafe { GetDriveTypeW(wide.as_ptr()) };
            if kind != DRIVE_FIXED && kind != DRIVE_REMOVABLE {
                continue;
            }
            let Some(directory) = open_for_attributes(&root, true) else {
                continue;
            };
            let matches = handle_information(directory.as_raw_handle() as HANDLE)
                .is_some_and(|information| information.dwVolumeSerialNumber == volume);
            if matches {
                return Some((root, directory));
            }
        }
        None
    }

    pub(super) fn locate(volume: u32, index: u64) -> Option<PathBuf> {
        let (_, root) = volume_root(volume)?;
        let descriptor = FILE_ID_DESCRIPTOR {
            dwSize: std::mem::size_of::<FILE_ID_DESCRIPTOR>() as u32,
            Type: FileIdType,
            Anonymous: FILE_ID_DESCRIPTOR_0 {
                FileId: index as i64,
            },
        };
        // SAFETY: root 句柄有效；descriptor 按文档填写；不需要安全属性。
        let handle = unsafe {
            OpenFileById(
                root.as_raw_handle() as HANDLE,
                &descriptor,
                FILE_READ_ATTRIBUTES,
                SHARE_ALL,
                std::ptr::null(),
                0,
            )
        };
        if handle == INVALID_HANDLE_VALUE || handle.is_null() {
            return None;
        }
        let path = final_path(handle);
        // SAFETY: handle 由 OpenFileById 返回且只关闭一次。
        unsafe { CloseHandle(handle) };
        path
    }

    fn final_path(handle: HANDLE) -> Option<PathBuf> {
        let mut buffer = vec![0_u16; 1024];
        loop {
            // SAFETY: buffer 长度与传入的容量一致。
            let length = unsafe {
                GetFinalPathNameByHandleW(
                    handle,
                    buffer.as_mut_ptr(),
                    buffer.len() as u32,
                    FILE_NAME_NORMALIZED | VOLUME_NAME_DOS,
                )
            } as usize;
            if length == 0 {
                return None;
            }
            if length < buffer.len() {
                buffer.truncate(length);
                break;
            }
            buffer.resize(length + 1, 0);
        }
        let text = OsString::from_wide(&buffer).to_string_lossy().into_owned();
        let text = if let Some(rest) = text.strip_prefix(r"\\?\UNC\") {
            format!(r"\\{rest}")
        } else {
            text.strip_prefix(r"\\?\").unwrap_or(&text).to_owned()
        };
        Some(PathBuf::from(text))
    }
}

#[cfg(not(windows))]
mod imp {
    use std::path::{Path, PathBuf};

    pub(super) fn read_file_id(_path: &Path) -> Option<String> {
        None
    }

    pub(super) fn locate(_volume: u32, _index: u64) -> Option<PathBuf> {
        None
    }
}
