use std::sync::{Condvar, Mutex};
use std::time::{Duration, Instant};

const MIB: u64 = 1024 * 1024;
pub(crate) const LIGHT_DECODE_WORKERS: usize = 4;

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Pressure {
    Normal,
    Saving,
    Critical,
}

#[cfg(windows)]
fn sample_memory() -> Option<(u64, u64, u32)> {
    use windows_sys::Win32::System::SystemInformation::{GlobalMemoryStatusEx, MEMORYSTATUSEX};

    let mut status = MEMORYSTATUSEX {
        dwLength: std::mem::size_of::<MEMORYSTATUSEX>() as u32,
        ..Default::default()
    };
    if unsafe { GlobalMemoryStatusEx(&mut status) } == 0 {
        return None;
    }
    let mut available = status.ullAvailPhys.min(status.ullAvailPageFile);
    if let Some(remaining) = job_process_headroom() {
        available = available.min(remaining);
    }
    Some((available / MIB, status.ullAvailPhys / MIB, status.dwMemoryLoad))
}

#[cfg(windows)]
fn job_process_headroom() -> Option<u64> {
    use std::ptr::null_mut;
    use windows_sys::Win32::System::{
        JobObjects::{
            JOB_OBJECT_LIMIT_PROCESS_MEMORY, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
            JobObjectExtendedLimitInformation, QueryInformationJobObject,
        },
        ProcessStatus::{K32GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS_EX},
        Threading::GetCurrentProcess,
    };

    let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
    let success = unsafe {
        QueryInformationJobObject(
            null_mut(),
            JobObjectExtendedLimitInformation,
            (&raw mut limits).cast(),
            size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            null_mut(),
        )
    };
    if success == 0
        || limits.BasicLimitInformation.LimitFlags & JOB_OBJECT_LIMIT_PROCESS_MEMORY == 0
    {
        return None;
    }

    let mut usage = PROCESS_MEMORY_COUNTERS_EX::default();
    let success = unsafe {
        K32GetProcessMemoryInfo(
            GetCurrentProcess(),
            (&raw mut usage).cast(),
            size_of::<PROCESS_MEMORY_COUNTERS_EX>() as u32,
        )
    };
    (success != 0).then(|| limits.ProcessMemoryLimit.saturating_sub(usage.PrivateUsage) as u64)
}

#[cfg(windows)]
pub(crate) fn memory_status() -> Option<(u64, u32)> {
    sample_memory().map(|(available, _, load)| (available, load))
}

#[cfg(not(windows))]
fn sample_memory() -> Option<(u64, u64, u32)> {
    None
}

struct Level {
    current: Pressure,
    recovering: Option<Instant>,
}

impl Level {
    const fn new() -> Self {
        Self { current: Pressure::Normal, recovering: None }
    }

    fn update(&mut self, now: Instant, available: u64, load: u32) {
        let next = if available < 768 || load >= 96 {
            Pressure::Critical
        } else if available < 2048 || load >= 90 {
            Pressure::Saving
        } else {
            Pressure::Normal
        };
        let recovered = match self.current {
            Pressure::Critical => available >= 1152 && load <= 93,
            Pressure::Saving => available >= 2560 && load <= 86,
            Pressure::Normal => false,
        };
        if next >= self.current || !recovered {
            self.recovering = None;
            self.current = self.current.max(next);
        } else if now.duration_since(*self.recovering.get_or_insert(now)) >= Duration::from_secs(15) {
            self.current = if self.current == Pressure::Critical { Pressure::Saving } else { Pressure::Normal };
            self.recovering = None;
        }
    }
}

struct Monitor {
    checked: Option<Instant>,
    capacity: Level,
    display: Level,
}

static MONITOR: Mutex<Monitor> = Mutex::new(Monitor {
    checked: None,
    capacity: Level::new(),
    display: Level::new(),
});

pub(crate) fn pressure() -> Pressure {
    pressure_levels().0
}

pub(crate) fn pressure_levels() -> (Pressure, Pressure) {
    let mut monitor = MONITOR.lock().unwrap_or_else(|error| error.into_inner());
    let now = Instant::now();
    if monitor.checked.is_none_or(|last| now.duration_since(last) >= Duration::from_secs(2)) {
        monitor.checked = Some(now);
        if let Some((available, physical, load)) = sample_memory() {
            monitor.capacity.update(now, available, load);
            // 后端进程限额不代表 WebView 的显示余量。可见图片沿用整机物理内存判据。
            monitor.display.update(now, physical, load);
        }
    }
    (monitor.capacity.current, monitor.display.current)
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum DecodeKind {
    Import,
    Preview,
    SmallPreview,
}

#[derive(Default)]
struct InFlight {
    count: usize,
    bytes: u64,
}

impl InFlight {
    fn combined(&self, other: &Self) -> Self {
        Self {
            count: self.count + other.count,
            bytes: self.bytes.saturating_add(other.bytes),
        }
    }

    fn fits(&self, bytes: u64, concurrency: usize, budget: u64) -> bool {
        self.count == 0
            || (self.count < concurrency && self.bytes.saturating_add(bytes) <= budget)
    }
}

#[derive(Default)]
struct Lane {
    active: InFlight,
    next_ticket: u64,
    serving: u64,
}

impl Lane {
    fn waiting(&self) -> bool {
        self.next_ticket != self.serving
    }
}

#[derive(Default)]
struct DecodeQueue {
    imports: Lane,
    previews: Lane,
    small_previews: Lane,
    last_shared: Option<DecodeKind>,
    previous_level: Option<Pressure>,
}

impl DecodeQueue {
    fn lane(&mut self, kind: DecodeKind) -> &mut Lane {
        match kind {
            DecodeKind::Import => &mut self.imports,
            DecodeKind::Preview => &mut self.previews,
            DecodeKind::SmallPreview => &mut self.small_previews,
        }
    }

    fn can_start(&self, kind: DecodeKind, bytes: u64, level: Pressure) -> bool {
        let imports = &self.imports.active;
        let previews = &self.previews.active;
        let small = &self.small_previews.active;
        if level == Pressure::Normal {
            return match kind {
                DecodeKind::Import => imports.fits(bytes, usize::MAX, 384 * MIB),
                _ => previews.combined(small).fits(bytes, 6, 256 * MIB),
            };
        }
        let other_waiting = match kind {
            DecodeKind::SmallPreview => return small.count < 3,
            DecodeKind::Import => self.previews.waiting(),
            DecodeKind::Preview => self.imports.waiting(),
        };
        if self.last_shared == Some(kind) && other_waiting {
            return false;
        }
        let shared = imports.combined(previews);
        shared.fits(bytes, LIGHT_DECODE_WORKERS, 8 * MIB)
            || (level == Pressure::Saving && shared.fits(bytes, 2, 64 * MIB))
    }
}

static DECODE_QUEUE: std::sync::LazyLock<Mutex<DecodeQueue>> =
    std::sync::LazyLock::new(Default::default);
static DECODE_CHANGED: Condvar = Condvar::new();

pub(crate) struct DecodePermit {
    kind: DecodeKind,
    bytes: u64,
}

impl DecodePermit {
    fn check_frame(decoder: &mut impl image::ImageDecoder) -> image::ImageResult<u64> {
        let bytes = decoder.total_bytes();
        let mut limits = image::Limits::default();
        limits.reserve(bytes)?;
        decoder.set_limits(limits)?;
        Ok(bytes)
    }

    pub(crate) fn for_preview(decoder: &mut impl image::ImageDecoder) -> image::ImageResult<Self> {
        Ok(Self::acquire_preview(Self::check_frame(decoder)?))
    }

    pub(crate) fn acquire_preview(bytes: u64) -> Self {
        let kind = if bytes <= MIB {
            DecodeKind::SmallPreview
        } else {
            DecodeKind::Preview
        };
        Self::reserve(kind, bytes)
    }

    pub(crate) fn for_decoder(
        decoder: &mut impl image::ImageDecoder,
        needs_rgba: bool,
    ) -> image::ImageResult<Self> {
        let bytes = Self::check_frame(decoder)?;
        let conversion = if needs_rgba && decoder.color_type() != image::ColorType::Rgba8 {
            let (w, h) = decoder.dimensions();
            (u64::from(w) * u64::from(h)).saturating_mul(4)
        } else {
            0
        };
        Ok(Self::acquire_import(bytes.saturating_add(conversion)))
    }

    pub(crate) fn acquire_import(bytes: u64) -> Self {
        Self::reserve(DecodeKind::Import, bytes)
    }

    fn reserve(kind: DecodeKind, bytes: u64) -> Self {
        let mut queue = DECODE_QUEUE.lock().unwrap_or_else(|error| error.into_inner());
        let mut ticket = None;
        loop {
            let level = pressure();
            if queue.previous_level.replace(level).is_some_and(|old| old > level) {
                DECODE_CHANGED.notify_all();
            }
            let lane = queue.lane(kind);
            if level != Pressure::Normal && ticket.is_none() {
                ticket = Some(lane.next_ticket);
                lane.next_ticket = lane.next_ticket.wrapping_add(1);
            }
            let our_turn = match ticket {
                Some(id) => id == lane.serving,
                None if kind == DecodeKind::Import => !queue.imports.waiting(),
                None => !queue.previews.waiting() && !queue.small_previews.waiting(),
            };
            if our_turn && queue.can_start(kind, bytes, level) {
                let lane = queue.lane(kind);
                lane.active.count += 1;
                lane.active.bytes += bytes;
                if ticket.is_some() {
                    lane.serving = lane.serving.wrapping_add(1);
                    DECODE_CHANGED.notify_all();
                }
                if kind != DecodeKind::SmallPreview {
                    queue.last_shared = Some(kind);
                }
                return Self { kind, bytes };
            }
            queue = DECODE_CHANGED.wait(queue).unwrap_or_else(|error| error.into_inner());
        }
    }
}

impl Drop for DecodePermit {
    fn drop(&mut self) {
        let mut queue = DECODE_QUEUE.lock().unwrap_or_else(|error| error.into_inner());
        let active = &mut queue.lane(self.kind).active;
        active.count -= 1;
        active.bytes -= self.bytes;
        DECODE_CHANGED.notify_all();
    }
}
