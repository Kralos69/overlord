# Overlord

> [!NOTE]
> **100% Vibecoded Experiment:** This entire app was vibecoded end-to-end as a test of a custom multi-agent setup running on **[Orca](https://github.com/stablyai/orca)**, using **Gemini 4 Neon** as the orchestrator and **DeepSeek V4.1 Flash (1214)** for basically cents. Treat it as an experimental showcase — inspect the code, verify checksums, and use at your own risk.

Overlord is a fast, on-demand Windows desktop command-and-control app for local system observability and tactical control. It pairs an industrial **Obsidian Instrument** HUD with a live 2D **Topology**, a toggleable Three.js **3D Observatory**, 100% offline endpoint resolution, 1-click **Eco Sweep**, and a zero-dangling **Clean Exit**.

![Overlord 3D Observatory](assets/media/observatory.gif)

Overlord runs entirely on demand with zero idle background footprint while closed, targets Windows 11 and 10 natively, and ships without custom kernel drivers or DirectX overlay injection.

## Features

- **Processes**: High-density virtualized process table with Hover-Lock row ordering, EMA CPU smoothing, composite `(PID, CreationTime)` identity, and safety-tiered controls — EcoQoS on/off, Suspend/Resume, Kill and Kill-Tree with confirmation, Open File Location, and a UTC / raw FILETIME creation-time toggle.
- **Eco Sweep**: 1-click revertible sweep that applies Windows EcoQoS to eligible background hogs (browsers, updaters, chat apps) while skipping every Protected Target. The header button shows the live affected count and clicking again restores the prior scheduling state; every mutation is journaled.
- **Network**: IPv4/IPv6 TCP + UDP socket table with owning-process links, 100% offline resolution via the Windows local DNS cache, Tailscale peer names, and built-in CIDR/domain heuristics, plus Provider Grouping and a strictly manual, on-demand `rDNS` lookup button (never triggered automatically).
- **Hardware Detection**: Auto-detected CPU name, logical cores, OS name/build, and hostname, alongside NVIDIA NVML live telemetry (temperature, utilization, VRAM, power, clock) with a DXGI GPU fallback for AMD/Intel (GPU name and VRAM total; unavailable sensors render as `—`, never `null` or `NaN`).
- **Visualizations**: Obsidian Instrument HUD with four live oscilloscopes (CPU load, memory matrix, GPU telemetry, egress surface); live 2D **Topology** with focus filters, spotlight search, frozen layout and pulse flow; toggleable Three.js **3D Observatory** with a clean deep-space skybox, Netrunner ICE cages, and 45° leader callouts.
- **Command Palette**: `Ctrl+K` keyboard-first search and dispatch across commands, processes, sockets, and rollbackable journal entries.
- **Action Journal**: Write-ahead SQLite WAL journal of every control mutation with drift-checked one-click rollback and interrupted-transaction reconciliation on startup.
- **Protected Targets**: Processes guarded by OS protection, anti-cheat/protected-game heuristics, self-process checks, or uncertain identity default to observation-only and are refused by the engine for EcoQoS, suspend, and kill writes.
- **Clean Exit**: Zero-dangling exit dialog that stops the engine in order and, by default, reverts Eco Sweep and all session EcoQoS changes before exit.
- **Driverless & Non-Injecting**: User-mode Rust engine using built-in Windows APIs with zero custom drivers, zero DirectX/Vulkan overlay injection, and no process injection.

## Screenshots

All screenshots use synthetic showcase telemetry (reserved documentation IP ranges and `.example` hostnames).

### Processes — Inspector Drawer & Tactical Controls
![Overlord Processes view with firefox.exe selected and the Inspector Drawer open](assets/media/processes.png)

### Network — Provider-Grouped Socket Table
![Overlord Network view grouped by provider with resolved remote endpoints](assets/media/network.png)

### Topology — 2D Live Constellation
![Overlord 2D Topology view with hostname-first labels and live arcs](assets/media/topology.png)

### Observatory — 3D Netrunner ICE Deck
![Overlord 3D Observatory with orbital rings, ICE shields, and callout labels](assets/media/observatory.png)

## Architecture

Overlord is a Rust workspace with a Tauri v2 / React HUD:

| Path | Role |
| --- | --- |
| `crates/overlord-protocol` | Shared, narrowly typed IPC request/response and telemetry schema. |
| `crates/overlord-engine` | On-demand Rust engine for process, network, GPU, and system telemetry plus journaled actions. |
| `src-tauri` | Tauri v2 shell, minimal capabilities, and bridge to the local engine. |
| `src` | React 19 + TypeScript HUD, including the 2D Topology and Three.js Observatory. |

## Quickstart & Build (Windows 10/11)

### Prerequisites

- **Rust** (stable toolchain, MSVC target)
- **Node.js** (with npm)
- **WebView2** runtime (preinstalled on current Windows 10/11)

### Development

```powershell
npm install
npx tauri dev
```

### Standalone Release Build

```powershell
npm run build
cargo build --release -p overlord-engine --bin overlord-engine
cargo build --release -p overlord --features tauri/custom-protocol
.\target\release\overlord.exe
```

### Tests & Checks

```powershell
cargo test --workspace
npm run typecheck
npm run build
```

## Safety, Privacy & Anti-Cheat

Overlord makes **zero automatic outbound network calls**: telemetry and IP resolution use only local Windows structures, the local DNS cache, local Tailscale peer names, and built-in heuristics. External reverse DNS runs only when you click `rDNS`, and the Action Journal is stored locally in SQLite WAL with drift-checked rollback.

Overlord is driverless and non-injecting: it installs no kernel drivers, performs no DirectX/Vulkan overlay hooking, and does not inject into other processes. **Protected Targets** are observed only and never receive EcoQoS, suspend, kill, or forced handle actions. These measures reduce risk and friction with anti-cheat systems, but Overlord does not claim guaranteed compatibility with evolving kernel anti-cheats. See [`SECURITY.md`](SECURITY.md) for the concrete IPC, privacy, and recovery guarantees implemented today.

## Roadmap (Planned)

The following ideas are **not implemented yet** and are listed here for clarity only:

- ETW live per-process bandwidth telemetry
- WFP Lockdown mode with bounded-expiry rollback watchdog
- Portmaster write adapter
- Sentinel mode

## License

MIT — see [`LICENSE`](LICENSE).
