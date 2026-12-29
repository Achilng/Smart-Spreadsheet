use std::sync::{Condvar, Mutex};
use std::time::{Duration, Instant};

const MIB: u64 = 1024 * 1024;

#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Pressure {
    Normal,
    Saving,
    Critical,
}

#[cfg(windows)]
fn memory_status() -> Option<(u64, u32)> {
    use windows_sys::Win32::System::SystemInformation::{GlobalMemoryStatusEx, MEMORYSTATUSEX};

    let mut status = MEMORYSTATUSEX {
        dwLength: std::mem::size_of::<MEMORYSTATUSEX>() as u32,
        ..Default::default()
    };
    let success = unsafe { GlobalMemoryStatusEx(&mut status) };
    (success != 0).then_some((status.ullAvailPhys / MIB, status.dwMemoryLoad))
}

#[cfg(not(windows))]
fn memory_status() -> Option<(u64, u32)> {
    None
}

struct Monitor {
    level: Pressure,
    checked: Option<Instant>,
    recovering: Option<Instant>,
}

static MONITOR: Mutex<Monitor> = Mutex::new(Monitor {
    level: Pressure::Normal,
    checked: None,
    recovering: None,
});

pub(crate) fn pressure() -> Pressure {
    let mut monitor = MONITOR.lock().unwrap_or_else(|error| error.into_inner());
    let now = Instant::now();
    if monitor.checked.is_some_and(|last| now.duration_since(last) < Duration::from_secs(2)) {
        return monitor.level;
    }
    monitor.checked = Some(now);
    let Some((available, load)) = memory_status() else {
        return monitor.level;
    };
    let next = if available < 768 || load >= 96 {
        Pressure::Critical
    } else if available < 2048 || load >= 90 {
        Pressure::Saving
    } else {
        Pressure::Normal
    };
    let recovered = match monitor.level {
        Pressure::Critical => available >= 1152 && load <= 93,
        Pressure::Saving => available >= 2560 && load <= 86,
        Pressure::Normal => false,
    };
    if next >= monitor.level || !recovered {
        monitor.recovering = None;
        monitor.level = monitor.level.max(next);
    } else if now.duration_since(*monitor.recovering.get_or_insert(now)) >= Duration::from_secs(15) {
        monitor.level = if monitor.level == Pressure::Critical { Pressure::Saving } else { Pressure::Normal };
        monitor.recovering = None;
    }
    monitor.level
}

struct InFlight {
    count: usize,
    bytes: u64,
}

struct DecodeQueue {
    active: Mutex<InFlight>,
    finished: Condvar,
}

impl DecodeQueue {
    const fn new() -> Self {
        Self {
            active: Mutex::new(InFlight { count: 0, bytes: 0 }),
            finished: Condvar::new(),
        }
    }

    fn acquire(&'static self, bytes: u64, normal: (usize, u64)) -> DecodePermit {
        let mut active = self.active.lock().unwrap_or_else(|error| error.into_inner());
        loop {
            let (concurrency, budget) = match pressure() {
                Pressure::Normal => normal,
                Pressure::Saving => (2, 64 * MIB),
                Pressure::Critical => (1, 32 * MIB),
            };
            if active.count == 0
                || (active.count < concurrency && active.bytes.saturating_add(bytes) <= budget)
            {
                active.count += 1;
                active.bytes += bytes;
                return DecodePermit { queue: self, bytes };
            }
            active = self.finished.wait(active).unwrap_or_else(|error| error.into_inner());
        }
    }
}

pub(crate) struct DecodePermit {
    queue: &'static DecodeQueue,
    bytes: u64,
}

impl DecodePermit {
    pub(crate) fn acquire(width: u32, height: u32) -> Self {
        static PREVIEWS: DecodeQueue = DecodeQueue::new();
        PREVIEWS.acquire((u64::from(width) * u64::from(height)).saturating_mul(4), (6, 256 * MIB))
    }

    pub(crate) fn acquire_import(bytes: u64) -> Self {
        // 导入另用一份预算，批量大图不能占满前台预览的解码名额。
        static IMPORTS: DecodeQueue = DecodeQueue::new();
        IMPORTS.acquire(bytes, (usize::MAX, 384 * MIB))
    }
}

impl Drop for DecodePermit {
    fn drop(&mut self) {
        let mut active = self.queue.active.lock().unwrap_or_else(|error| error.into_inner());
        active.count -= 1;
        active.bytes -= self.bytes;
        self.queue.finished.notify_all();
    }
}
