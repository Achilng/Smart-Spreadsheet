use std::fs::File;
use std::os::windows::fs::{FileExt, MetadataExt, OpenOptionsExt};
use std::os::windows::io::AsRawHandle;
use std::path::Path;
use std::sync::{
    Arc, Mutex, MutexGuard,
    atomic::{AtomicBool, Ordering},
};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use rusqlite::Connection;
use windows_sys::Win32::Storage::FileSystem::{
    FILE_ATTRIBUTE_OFFLINE, FILE_ATTRIBUTE_RECALL_ON_DATA_ACCESS, FILE_ATTRIBUTE_RECALL_ON_OPEN,
    FILE_FLAG_OPEN_NO_RECALL, GetDriveTypeW, GetFinalPathNameByHandleW, GetVolumePathNameW,
};

use crate::memory::{self, Pressure};

const MIB: u64 = 1024 * 1024;
const PAGE: u64 = 4096;
const LOCK_OFFSET: u64 = 1024 * MIB;
const REMOTE_DATA: u32 =
    FILE_ATTRIBUTE_OFFLINE | FILE_ATTRIBUTE_RECALL_ON_DATA_ACCESS | FILE_ATTRIBUTE_RECALL_ON_OPEN;
static READER: Mutex<()> = Mutex::new(());

// 只给 Windows 文件缓存预读，不解析文件。其他平台关闭额外的文件描述符可能释放 SQLite 的锁。
pub(super) struct ReadAhead {
    _slot: MutexGuard<'static, ()>,
    stop: Arc<AtomicBool>,
    thread: Option<JoinHandle<()>>,
}

impl ReadAhead {
    pub(super) fn start(connection: &Connection) -> Option<Self> {
        Self::start_bounded(connection, u64::MAX)
    }

    pub(super) fn start_bounded(connection: &Connection, max_bytes: u64) -> Option<Self> {
        Self::start_bounded_if(connection, max_bytes, |_| true)
    }

    pub(super) fn start_bounded_if(
        connection: &Connection,
        max_bytes: u64,
        allow_after_probe: impl FnOnce(u64) -> bool,
    ) -> Option<Self> {
        let slot = READER.try_lock().ok()?;
        let path = Path::new(connection.path()?);
        let metadata = path.metadata().ok()?;
        let len = metadata.len();
        if len < 512 * MIB
            || len > max_bytes
            || !metadata.is_file()
            || metadata.file_attributes() & REMOTE_DATA != 0
            || memory::pressure() != Pressure::Normal
            || memory::memory_status()?.0 < len / MIB + 3072
        {
            return None;
        }
        let file = File::options()
            .read(true)
            .custom_flags(FILE_FLAG_OPEN_NO_RECALL)
            .open(path)
            .ok()?;
        let actual = file.metadata().ok()?;
        if !actual.is_file()
            || actual.len() != len
            || actual.file_attributes() & REMOTE_DATA != 0
            || !fixed_volume(&file)
            || !cold(&file, len)
            || !allow_after_probe(len)
        {
            return None;
        }
        let stop = Arc::new(AtomicBool::new(false));
        let cancel = stop.clone();
        let thread = thread::Builder::new()
            .spawn(move || {
                let mut buffer = vec![0; MIB as usize];
                for offset in (0..len).step_by(buffer.len()) {
                    if cancel.load(Ordering::Relaxed)
                        || (offset % (64 * MIB) == 0 && memory::pressure() != Pressure::Normal)
                    {
                        break;
                    }
                    // 跳过包含 SQLite 字节锁的区域。
                    if offset == LOCK_OFFSET {
                        continue;
                    }
                    if file.seek_read(&mut buffer, offset).ok() != Some(buffer.len()) {
                        break;
                    }
                }
            })
            .ok()?;
        Some(Self {
            _slot: slot,
            stop,
            thread: Some(thread),
        })
    }
}

impl Drop for ReadAhead {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

fn fixed_volume(file: &File) -> bool {
    const DRIVE_FIXED: u32 = 3;
    let mut path = [0u16; 1024];
    let mut root = [0u16; 512];
    // SAFETY: file 在调用期间保持打开。两个缓冲区按 UTF-16 单元传入长度，路径过长时跳过。
    unsafe {
        let n = GetFinalPathNameByHandleW(
            file.as_raw_handle(),
            path.as_mut_ptr(),
            path.len() as u32,
            0,
        );
        n > 0
            && n < path.len() as u32
            && GetVolumePathNameW(path.as_ptr(), root.as_mut_ptr(), root.len() as u32) != 0
            && GetDriveTypeW(root.as_ptr()) == DRIVE_FIXED
    }
}

fn cold(file: &File, len: u64) -> bool {
    let mut sample = [0; PAGE as usize];
    let mut slow = 0;
    for i in 1..=32 {
        let mut offset = (len / PAGE * i / 33) * PAGE;
        if (LOCK_OFFSET..LOCK_OFFSET + MIB).contains(&offset) {
            offset -= MIB;
        }
        let start = Instant::now();
        if file.seek_read(&mut sample, offset).ok() != Some(sample.len()) {
            return false;
        }
        if start.elapsed() >= Duration::from_micros(60) {
            slow += 1;
        }
    }
    slow >= 16
}
