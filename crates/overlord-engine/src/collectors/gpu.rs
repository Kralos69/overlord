use overlord_protocol::GpuSnapshot;
use std::sync::Mutex;

/// Persistent NVML collector. One background thread performs the expensive
/// `nvmlInit_v2` + static metadata queries once; snapshots only query dynamic
/// counters (temperature, utilization, memory used, power, clock).
pub struct GpuLease {
    released: bool,
}

impl GpuLease {
    /// Explicitly release this engine's reference to the NVML session. The last
    /// lease (or `gpu::shutdown`) calls `nvmlShutdown()` and unloads `nvml.dll`.
    pub fn release(&mut self) {
        if !self.released {
            self.released = true;
            imp::release();
        }
    }
}

impl Drop for GpuLease {
    fn drop(&mut self) {
        self.release();
    }
}

/// Start NVML/DXGI initialization on a background thread if it is not already
/// running. Returns a lease that releases this engine's session reference.
pub fn start() -> GpuLease {
    imp::start()
}

/// Query the current GPU snapshot. Returns an unavailable snapshot while
/// initialization is still running or when no session is active.
pub fn snapshot() -> GpuSnapshot {
    imp::snapshot()
}

/// Explicitly shut down the active GPU session and unload the library. Safe to
/// call multiple times.
pub fn shutdown() {
    imp::shutdown();
}

#[cfg(windows)]
mod imp {
    use super::*;
    use libloading::Library;
    use std::ffi::{c_void, CStr};
    use std::sync::{Arc, MutexGuard};
    use std::thread::JoinHandle;

    #[repr(C)]
    struct Util {
        gpu: u32,
        memory: u32,
    }

    #[repr(C)]
    struct Mem {
        total: u64,
        free: u64,
        used: u64,
    }

    type InitFn = unsafe extern "C" fn() -> i32;
    type ShutdownFn = unsafe extern "C" fn() -> i32;
    type DeviceFn = unsafe extern "C" fn(u32, *mut *mut c_void) -> i32;
    type StrFn = unsafe extern "C" fn(*mut c_void, *mut i8, u32) -> i32;
    type DriverFn = unsafe extern "C" fn(*mut i8, u32) -> i32;
    type U32Fn = unsafe extern "C" fn(*mut c_void, u32, *mut u32) -> i32;
    type UtilFn = unsafe extern "C" fn(*mut c_void, *mut Util) -> i32;
    type MemFn = unsafe extern "C" fn(*mut c_void, *mut Mem) -> i32;
    type PowerFn = unsafe extern "C" fn(*mut c_void, *mut u32) -> i32;

    struct NvmlSession {
        _lib: Library,
        shutdown: ShutdownFn,
        device: *mut c_void,
        get_temp: Option<U32Fn>,
        get_util: Option<UtilFn>,
        get_mem: Option<MemFn>,
        get_power: Option<PowerFn>,
        get_clock: Option<U32Fn>,
        name: Option<String>,
        driver_version: Option<String>,
        memory_total_bytes: Option<u64>,
    }

    // The device handle and function pointers are only used while the session
    // is owned by the collector mutex, and the library stays loaded for the
    // entire lifetime of the session.
    unsafe impl Send for NvmlSession {}

    impl NvmlSession {
        fn initialize() -> Option<Self> {
            unsafe {
                let lib =
                    Library::new(crate::win::system32_dll("nvml.dll")).ok()?;
                let init = *lib.get::<InitFn>(b"nvmlInit_v2\0").ok()?;
                let shutdown = *lib.get::<ShutdownFn>(b"nvmlShutdown\0").ok()?;
                let device_fn =
                    *lib.get::<DeviceFn>(b"nvmlDeviceGetHandleByIndex_v2\0").ok()?;
                if init() != 0 {
                    return None;
                }

                let mut device = std::ptr::null_mut();
                if device_fn(0, &mut device) != 0 {
                    shutdown();
                    return None;
                }

                let str_fn = lib.get::<StrFn>(b"nvmlDeviceGetName\0").ok().map(|s| *s);
                let driver_fn = lib
                    .get::<DriverFn>(b"nvmlSystemGetDriverVersion\0")
                    .ok()
                    .map(|s| *s);
                let get_mem = lib
                    .get::<MemFn>(b"nvmlDeviceGetMemoryInfo\0")
                    .ok()
                    .map(|s| *s);
                let get_temp = lib
                    .get::<U32Fn>(b"nvmlDeviceGetTemperature\0")
                    .ok()
                    .map(|s| *s);
                let get_util = lib
                    .get::<UtilFn>(b"nvmlDeviceGetUtilizationRates\0")
                    .ok()
                    .map(|s| *s);
                let get_power = lib
                    .get::<PowerFn>(b"nvmlDeviceGetPowerUsage\0")
                    .ok()
                    .map(|s| *s);
                let get_clock = lib
                    .get::<U32Fn>(b"nvmlDeviceGetClockInfo\0")
                    .ok()
                    .map(|s| *s);

                let name = str_fn.and_then(|f| {
                    let mut buf = [0i8; 96];
                    if f(device, buf.as_mut_ptr(), 96) == 0 {
                        Some(CStr::from_ptr(buf.as_ptr()).to_string_lossy().into_owned())
                    } else {
                        None
                    }
                });
                let driver_version = driver_fn.and_then(|f| {
                    let mut buf = [0i8; 96];
                    if f(buf.as_mut_ptr(), 96) == 0 {
                        Some(CStr::from_ptr(buf.as_ptr()).to_string_lossy().into_owned())
                    } else {
                        None
                    }
                });
                let memory_total_bytes = get_mem.and_then(|f| {
                    let mut mem = Mem {
                        total: 0,
                        free: 0,
                        used: 0,
                    };
                    if f(device, &mut mem) == 0 {
                        Some(mem.total)
                    } else {
                        None
                    }
                });

                Some(Self {
                    _lib: lib,
                    shutdown,
                    device,
                    get_temp,
                    get_util,
                    get_mem,
                    get_power,
                    get_clock,
                    name,
                    driver_version,
                    memory_total_bytes,
                })
            }
        }

        fn snapshot(&self) -> GpuSnapshot {
            unsafe {
                let mut temperature = 0u32;
                let temperature_c = self.get_temp.and_then(|f| {
                    if f(self.device, 0, &mut temperature) == 0 {
                        Some(temperature)
                    } else {
                        None
                    }
                });

                let mut util_pair = None;
                if let Some(f) = self.get_util {
                    let mut util = Util { gpu: 0, memory: 0 };
                    if f(self.device, &mut util) == 0 {
                        util_pair = Some((util.gpu, util.memory));
                    }
                }

                let mut memory_used = None;
                if let Some(f) = self.get_mem {
                    let mut mem = Mem {
                        total: 0,
                        free: 0,
                        used: 0,
                    };
                    if f(self.device, &mut mem) == 0 {
                        memory_used = Some(mem.used);
                    }
                }

                let mut power = 0u32;
                let power_mw = self.get_power.and_then(|f| {
                    if f(self.device, &mut power) == 0 {
                        Some(power)
                    } else {
                        None
                    }
                });

                let mut clock = 0u32;
                let graphics_clock_mhz = self.get_clock.and_then(|f| {
                    if f(self.device, 0, &mut clock) == 0 {
                        Some(clock)
                    } else {
                        None
                    }
                });

                GpuSnapshot {
                    available: true,
                    name: self.name.clone(),
                    temperature_c,
                    utilization_gpu_pct: util_pair.map(|(gpu, _)| gpu),
                    utilization_mem_pct: util_pair.map(|(_, memory)| memory),
                    memory_used_bytes: memory_used,
                    memory_total_bytes: self.memory_total_bytes,
                    power_watts: power_mw.map(|milliwatts| milliwatts as f32 / 1000.0),
                    graphics_clock_mhz,
                    driver_version: self.driver_version.clone(),
                }
            }
        }
    }

    impl Drop for NvmlSession {
        fn drop(&mut self) {
            // `Drop::drop` runs before fields (including `_lib`) are dropped, so
            // nvmlShutdown executes while nvml.dll is still loaded.
            unsafe {
                (self.shutdown)();
            }
        }
    }

    #[repr(C)]
    struct Guid {
        data1: u32,
        data2: u16,
        data3: u16,
        data4: [u8; 8],
    }

    #[repr(C)]
    struct AdapterDesc1 {
        description: [u16; 128],
        vendor_id: u32,
        device_id: u32,
        subsys_id: u32,
        revision: u32,
        dedicated_video_memory: usize,
        dedicated_system_memory: usize,
        shared_system_memory: usize,
        adapter_luid_low: u32,
        adapter_luid_high: i32,
        flags: u32,
    }

    type CreateDxgiFactory1Fn =
        unsafe extern "system" fn(*const Guid, *mut *mut c_void) -> i32;
    type EnumAdapters1Fn = unsafe extern "system" fn(*mut c_void, u32, *mut *mut c_void) -> i32;
    type GetDesc1Fn = unsafe extern "system" fn(*mut c_void, *mut AdapterDesc1) -> i32;
    type ReleaseFn = unsafe extern "system" fn(*mut c_void) -> u32;

    const DXGI_ADAPTER_FLAG_SOFTWARE: u32 = 2;

    unsafe fn com_fn<T>(obj: *mut c_void, index: usize) -> Option<T> {
        if obj.is_null() {
            return None;
        }
        unsafe {
            let vtable = *(obj as *const *mut *const c_void);
            if vtable.is_null() {
                return None;
            }
            let entry = *vtable.add(index);
            if entry.is_null() {
                return None;
            }
            Some(std::mem::transmute_copy(&entry))
        }
    }

    /// Universal non-NVIDIA GPU fallback via DXGI. Uses only the static adapter
    /// name and dedicated VRAM; NVML-only live sensors remain `None`.
    struct DxgiGpu {
        _lib: Library,
        name: Option<String>,
        memory_total_bytes: Option<u64>,
    }

    impl DxgiGpu {
        fn initialize() -> Option<Self> {
            unsafe {
                let lib =
                    Library::new(crate::win::system32_dll("dxgi.dll")).ok()?;
                let create: CreateDxgiFactory1Fn =
                    *lib.get::<CreateDxgiFactory1Fn>(b"CreateDXGIFactory1\0").ok()?;
                // IID_IDXGIFactory1 = {770aae78-f26f-4dba-a829-253c83d1b387}
                let iid = Guid {
                    data1: 0x770a_ae78,
                    data2: 0xf26f,
                    data3: 0x4dba,
                    data4: [0xa8, 0x29, 0x25, 0x3c, 0x83, 0xd1, 0xb3, 0x87],
                };
                let mut factory: *mut c_void = std::ptr::null_mut();
                if create(&iid, &mut factory) < 0 || factory.is_null() {
                    return None;
                }
                let enum_adapters: Option<EnumAdapters1Fn> = com_fn(factory, 12);
                let release: Option<ReleaseFn> = com_fn(factory, 2);
                let mut best: Option<(String, u64)> = None;
                if let Some(enum_fn) = enum_adapters {
                    for index in 0..64u32 {
                        let mut adapter: *mut c_void = std::ptr::null_mut();
                        if enum_fn(factory, index, &mut adapter) < 0 || adapter.is_null() {
                            break;
                        }
                        let get_desc: Option<GetDesc1Fn> = com_fn(adapter, 10);
                        if let Some(get_desc) = get_desc {
                            let mut desc: AdapterDesc1 = std::mem::zeroed();
                            if get_desc(adapter, &mut desc) >= 0
                                && (desc.flags & DXGI_ADAPTER_FLAG_SOFTWARE) == 0
                            {
                                let end = desc
                                    .description
                                    .iter()
                                    .position(|&c| c == 0)
                                    .unwrap_or(desc.description.len());
                                let name = String::from_utf16_lossy(&desc.description[..end])
                                    .trim()
                                    .to_string();
                                let memory = desc.dedicated_video_memory as u64;
                                let replace = match &best {
                                    None => true,
                                    Some((_, best_memory)) => memory > *best_memory,
                                };
                                if replace {
                                    let label = if name.is_empty() {
                                        "GPU".to_string()
                                    } else {
                                        name
                                    };
                                    best = Some((label, memory));
                                }
                            }
                        }
                        if let Some(release_fn) = release {
                            release_fn(adapter);
                        }
                    }
                }
                if let Some(release_fn) = release {
                    release_fn(factory);
                }
                let (name, memory_total_bytes) = best?;
                Some(Self {
                    _lib: lib,
                    name: Some(name),
                    memory_total_bytes: Some(memory_total_bytes),
                })
            }
        }

        fn snapshot(&self) -> GpuSnapshot {
            GpuSnapshot {
                available: true,
                name: self.name.clone(),
                temperature_c: None,
                utilization_gpu_pct: None,
                utilization_mem_pct: None,
                memory_used_bytes: None,
                memory_total_bytes: self.memory_total_bytes,
                power_watts: None,
                graphics_clock_mhz: None,
                driver_version: None,
            }
        }
    }

    enum Backend {
        Nvml(NvmlSession),
        Dxgi(DxgiGpu),
    }

    impl Backend {
        fn snapshot(&self) -> GpuSnapshot {
            match self {
                Backend::Nvml(session) => session.snapshot(),
                Backend::Dxgi(gpu) => gpu.snapshot(),
            }
        }
    }

    enum Phase {
        Initializing,
        Ready(Backend),
        Unavailable,
        ShutDown,
    }

    struct Collector {
        state: Mutex<Phase>,
        init_thread: Mutex<Option<JoinHandle<()>>>,
    }

    impl Collector {
        fn start() -> Arc<Self> {
            let collector = Arc::new(Self {
                state: Mutex::new(Phase::Initializing),
                init_thread: Mutex::new(None),
            });
            let worker = Arc::clone(&collector);
            let spawn_result = std::thread::Builder::new()
                .name("overlord-nvml-init".into())
                .spawn(move || {
                    // NVML is NVIDIA-only; any failure (missing DLL, no NVIDIA
                    // GPU, driver refusal) falls back to DXGI for AMD/Intel/etc.
                    let backend = NvmlSession::initialize()
                        .map(Backend::Nvml)
                        .or_else(|| DxgiGpu::initialize().map(Backend::Dxgi));
                    let mut state = worker.state.lock().unwrap_or_else(|e| e.into_inner());
                    match backend {
                        Some(backend) => {
                            if matches!(*state, Phase::ShutDown) {
                                drop(state);
                                drop(backend);
                            } else {
                                *state = Phase::Ready(backend);
                            }
                        }
                        None => {
                            if matches!(*state, Phase::Initializing) {
                                *state = Phase::Unavailable;
                            }
                        }
                    }
                });
            match spawn_result {
                Ok(handle) => {
                    *collector
                        .init_thread
                        .lock()
                        .unwrap_or_else(|e| e.into_inner()) = Some(handle);
                }
                Err(_) => {
                    *collector.state.lock().unwrap_or_else(|e| e.into_inner()) =
                        Phase::Unavailable;
                }
            }
            collector
        }

        fn snapshot(&self) -> GpuSnapshot {
            let state = self.state.lock().unwrap_or_else(|e| e.into_inner());
            match &*state {
                Phase::Ready(backend) => backend.snapshot(),
                _ => crate::unavailable_gpu(),
            }
        }

        fn shutdown(&self) {
            let previous = {
                let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
                if matches!(*state, Phase::ShutDown) {
                    Phase::ShutDown
                } else {
                    std::mem::replace(&mut *state, Phase::ShutDown)
                }
            };
            if let Phase::Ready(backend) = previous {
                // Calls nvmlShutdown before dropping the library handle.
                drop(backend);
            }
            let handle = self
                .init_thread
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .take();
            if let Some(handle) = handle {
                if handle.thread().id() != std::thread::current().id() {
                    let _ = handle.join();
                }
            }
        }
    }

    impl Drop for Collector {
        fn drop(&mut self) {
            self.shutdown();
        }
    }

    struct Registry {
        active: usize,
        collector: Option<Arc<Collector>>,
    }

    static REGISTRY: Mutex<Registry> = Mutex::new(Registry {
        active: 0,
        collector: None,
    });

    fn registry() -> MutexGuard<'static, Registry> {
        REGISTRY.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub(super) fn start() -> GpuLease {
        let mut reg = registry();
        reg.active += 1;
        if reg.collector.is_none() {
            reg.collector = Some(Collector::start());
        }
        GpuLease { released: false }
    }

    pub(super) fn snapshot() -> GpuSnapshot {
        let collector = registry().collector.clone();
        match collector {
            Some(collector) => collector.snapshot(),
            None => crate::unavailable_gpu(),
        }
    }

    pub(super) fn release() {
        let to_shutdown = {
            let mut reg = registry();
            reg.active = reg.active.saturating_sub(1);
            if reg.active == 0 {
                reg.collector.take()
            } else {
                None
            }
        };
        if let Some(collector) = to_shutdown {
            collector.shutdown();
        }
    }

    pub(super) fn shutdown() {
        let collector = {
            let mut reg = registry();
            // Tear down the shared session when this is the only engine using
            // it; in multi-engine hosts the last lease release tears it down.
            if reg.active <= 1 {
                reg.collector.take()
            } else {
                None
            }
        };
        if let Some(collector) = collector {
            collector.shutdown();
        }
    }

    #[cfg(test)]
    pub(super) fn dxgi_probe() -> Option<GpuSnapshot> {
        DxgiGpu::initialize().map(|gpu| gpu.snapshot())
    }
}

#[cfg(not(windows))]
mod imp {
    use overlord_protocol::GpuSnapshot;
    use super::GpuLease;

    pub(super) fn start() -> GpuLease {
        GpuLease { released: false }
    }

    pub(super) fn snapshot() -> GpuSnapshot {
        crate::unavailable_gpu()
    }

    pub(super) fn release() {}

    pub(super) fn shutdown() {}
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{Duration, Instant};

    #[test]
    fn nvml_collects_without_panicking() {
        let _lease = start();
        let deadline = Instant::now() + Duration::from_secs(3);
        let mut gpu = snapshot();
        while !gpu.available && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(10));
            gpu = snapshot();
        }
        println!(
            "GPU {:?}, temp {:?}, VRAM {:?}/{:?}",
            gpu.name, gpu.temperature_c, gpu.memory_used_bytes, gpu.memory_total_bytes
        );
        shutdown();
    }

    #[cfg(windows)]
    #[test]
    fn dxgi_fallback_enumerates_non_software_adapter() {
        let gpu = imp::dxgi_probe().expect("DXGI should enumerate a hardware adapter");
        println!(
            "DXGI fallback GPU: {:?}, VRAM {:?}",
            gpu.name, gpu.memory_total_bytes
        );
        assert!(gpu.available);
        assert!(gpu.name.as_deref().is_some_and(|name| !name.is_empty()));
        assert!(gpu.memory_total_bytes.is_some());
        assert!(gpu.temperature_c.is_none());
        assert!(gpu.power_watts.is_none());
    }
}
