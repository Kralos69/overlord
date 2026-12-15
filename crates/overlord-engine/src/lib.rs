//! Local, narrowly typed Overlord engine. OS mutation is deliberately limited to EcoQoS.
pub mod actions;
pub mod collectors;
pub mod identity;
pub mod journal;
pub mod ipc;
#[cfg(windows)]
pub(crate) mod win;

use overlord_protocol::{
    EngineHealth, GpuSnapshot, PolicyOwner, PostureReport, TelemetrySnapshot,
};
use std::time::Instant;

pub const MAX_SESSION_ACTIONS: usize = 2048;

pub struct Engine {
    pub journal: journal::ActionJournal,
    started: Instant,
    pub session_actions: Vec<String>,
    pub gaming_posture_journal_ids: Vec<String>,
    pub gaming_posture_active: bool,
    pub gaming_posture_count: usize,
    gpu_lease: collectors::gpu::GpuLease,
}

impl Engine {
    pub fn open(path: impl AsRef<std::path::Path>) -> Result<Self, String> {
        let journal = journal::ActionJournal::open(path).map_err(|e| e.to_string())?;
        journal.reconcile_pending();
        // Warm the cached host detection once at engine startup.
        let _ = collectors::system::info();
        let gpu_lease = collectors::gpu::start();
        collectors::resolver::start_background_refresh();
        Ok(Self {
            journal,
            started: Instant::now(),
            session_actions: Vec::new(),
            gaming_posture_journal_ids: Vec::new(),
            gaming_posture_active: false,
            gaming_posture_count: 0,
            gpu_lease,
        })
    }

    pub fn snapshot(&self, client_pid: Option<u32>) -> TelemetrySnapshot {
        let mut snapshot = collectors::collect(self.started.elapsed().as_millis() as u64, client_pid);
        snapshot.health.gaming_posture_active = self.gaming_posture_active;
        snapshot.health.gaming_posture_count = self.gaming_posture_count;
        snapshot
    }

    pub fn record_session_action(&mut self, id: String) {
        if self.session_actions.len() >= MAX_SESSION_ACTIONS {
            let overflow = self.session_actions.len() + 1 - MAX_SESSION_ACTIONS;
            self.session_actions.drain(0..overflow);
        }
        self.session_actions.push(id);
    }

    pub fn set_gaming_posture(
        &mut self,
        enabled: bool,
        client_pid: Option<u32>,
    ) -> Result<PostureReport, actions::ActionError> {
        if enabled {
            actions::apply_gaming_posture(self, client_pid)
        } else {
            actions::revert_gaming_posture_with_client(self, client_pid)
        }
    }

    pub fn health_stub() -> EngineHealth {
        EngineHealth { engine_pid: std::process::id(), elevated: false, uptime_ms: 0, etw_dropped_events: 0,
            policy_owner: PolicyOwner::WindowsWfp, protected_target_count: 0, active_handles_held: 0, zero_driver_mode: true,
            gaming_posture_active: false, gaming_posture_count: 0 }
    }
}

impl Drop for Engine {
    fn drop(&mut self) {
        // Tear down NVML explicitly (when this is the last engine) and release
        // our lease so nvmlShutdown() and nvml.dll unload before exit.
        collectors::gpu::shutdown();
        self.gpu_lease.release();
    }
}

pub fn unavailable_gpu() -> GpuSnapshot {
    GpuSnapshot { available: false, name: None, temperature_c: None, utilization_gpu_pct: None,
        utilization_mem_pct: None, memory_used_bytes: None, memory_total_bytes: None,
        power_watts: None, graphics_clock_mhz: None, driver_version: None }
}
