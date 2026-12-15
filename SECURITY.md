# Security

Overlord is a local Windows system observability and tactical control tool. This document describes only the security properties implemented in the current codebase: least-privilege UI capabilities, a hardened local Named Pipe boundary, offline-first behavior, observation-only Protected Targets, and recoverable mutations.

## Privilege Separation

The React/Tauri UI runs with minimal Tauri capabilities (`core:default` only) and exposes no generic command execution. System access happens in a separate Rust engine process that the Tauri bridge spawns on demand with a per-launch pipe name and a random session nonce. The UI holds a Named Pipe connection to that engine, and the engine is bound to a Windows Job Object with `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` so it cannot outlive the UI process.

## Hardened Named Pipe IPC

- **Remote client rejection**: Pipes are created with `PIPE_REJECT_REMOTE_CLIENTS`.
- **Anti-squatting**: The server claims the pipe with `FILE_FLAG_FIRST_PIPE_INSTANCE` and a unique per-launch pipe name.
- **Restricted DACL**: The pipe security descriptor grants access only to the current user SID, `SYSTEM`, and `BUILTIN\Administrators`.
- **Client verification**: The engine checks that the connected client PID matches the expected UI process, holds a handle to that client for the connection lifetime, and verifies the client token belongs to the same logon session as the engine.
- **Stdin-only nonce**: At least 128 bits of hexadecimal nonce material are delivered over stdin only, never through command-line arguments. The first request must be `Authenticate` with the matching nonce; any other request is rejected, and replayed `Authenticate` requests are rejected after authentication.
- **Narrowly typed RPC**: Frames are length-prefixed JSON capped at 16 MiB, and the engine RPC exposes only narrowly typed commands (`authenticate`, `ping`, `getSnapshot`, `setEcoQos`, `suspendProcess`, `killProcess`, `listJournal`, `rollbackAction`, `resolveIp`, `setGamingPosture`, and `shutdown`). There is no generic elevated execution primitive. Opening an executable's folder is a dedicated Tauri command that launches Explorer on the validated path.

## Offline-First Privacy

Overlord makes **zero automatic outbound network calls**. Snapshot collection reads only local sources: the Windows local DNS cache with no wire query, local Tailscale peer names, and built-in CIDR/domain heuristics. The only name-resolution call that can leave the machine is the explicit `rDNS` action the user clicks per endpoint, and the UI caches it for the session.

The Action Journal is stored locally in SQLite WAL mode under `%LOCALAPPDATA%\Overlord\journal.db`. No WHOIS, GeoIP, hash reputation, or Authenticode lookup is implemented in the current app.

## Protected Targets

Processes matching OS-critical, Protected Process Light, anti-cheat/protected-game heuristics, self-process, or uncertain-identity rules default to observation-only. The engine refuses EcoQoS, suspend, and kill writes to them with `protectedTargetDenied`, and Eco Sweep skips them and reports the skipped count. Process identity is the composite `(PID, CreationTime)` pair; a mismatch or uncertain identity blocks mutating actions.

## Write-Ahead Recovery

Every control mutation is durably written to the SQLite Action Journal with `journal_mode=WAL` and `synchronous=FULL` before OS state changes: first as `pending`, then updated to `applied`, `failed`, or `rolledBack`. Rollback compares live state against the recorded baseline and returns `driftDetected` instead of overwriting external changes unless the user explicitly requests force rollback. On startup, any interrupted `pending` entry is marked `driftDetected` with a note and is never blindly replayed.

Clean Exit stops the engine in order, optionally reverts Eco Sweep and session EcoQoS changes first, marks reverted entries in the journal, releases the GPU collector session, and checkpoints the WAL on a clean shutdown. Closing the UI also closes the Job Object, which terminates the engine if the orderly shutdown path is not reached.

## Anti-Cheat Position

Overlord uses no custom or third-party ring-0 drivers and never injects DirectX/Vulkan overlays or API hooks. It does not inject into other processes. This reduces risk without claiming guaranteed compatibility with evolving kernel anti-cheats.

## Not Implemented Today

WFP Lockdown/watchdog filtering, OS-critical elevated confirmation dialogs, Authenticode/hash verification, WHOIS/GeoIP enrichment, and Smart Summon are not implemented in the current app. See the **Roadmap (Planned)** section of [`README.md`](README.md) for future ideas.
