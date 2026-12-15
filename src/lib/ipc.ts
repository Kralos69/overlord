import { invoke } from "@tauri-apps/api/core";
import type {
  ActionJournalEntry,
  EndpointResolution,
  PostureReport,
  ProcessKey,
  ShutdownReport,
  TelemetrySnapshot,
} from "../types/protocol";
export interface UiError { code: string; message: string }
const tauriAvailable = () => typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
export function parseUiError(error: unknown): UiError { const raw=typeof error==="string"?error:error instanceof Error?error.message:String(error); try { const parsed=JSON.parse(raw) as Partial<UiError>; if(parsed.message)return {code:parsed.code??"internal",message:parsed.message}; } catch {} return {code:"internal",message:raw}; }
export const getSnapshot=():Promise<TelemetrySnapshot>=>invoke("get_snapshot");
export const setEcoQos=(target:ProcessKey,enabled:boolean):Promise<ActionJournalEntry>=>invoke("set_eco_qos",{target,enabled});
export const listJournal=(limit:number):Promise<ActionJournalEntry[]>=>invoke("list_journal",{limit});
export const rollbackAction=(journalId:string,forceOnDrift:boolean):Promise<ActionJournalEntry>=>invoke("rollback_action",{journalId,forceOnDrift});
export const gameSafeQuit=(revertSessionEcoQos:boolean):Promise<ShutdownReport>=>invoke("game_safe_quit",{revertSessionEcoQos});
export const resolveIp=(ip:string):Promise<EndpointResolution>=>invoke("resolve_ip",{ip});
export const suspendProcess=(target:ProcessKey,suspended:boolean):Promise<ActionJournalEntry>=>invoke("suspend_process",{target,suspended});
export const killProcess=(target:ProcessKey,killTree:boolean):Promise<ActionJournalEntry>=>invoke("kill_process",{target,killTree});
export const setGamingPosture=(enabled:boolean):Promise<PostureReport>=>invoke("set_gaming_posture",{enabled});
export const openFileLocation=(exePath:string):Promise<void>=>invoke("open_file_location",{exePath});
export {tauriAvailable};
