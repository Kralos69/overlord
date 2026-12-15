use overlord_protocol::{ActionJournalEntry, ActionKind, EcoQosState, JournalStatus, ProcessKey, SafetyTier};
use rusqlite::{params, Connection, OptionalExtension};
use std::path::Path;

pub struct ActionJournal { conn: std::sync::Mutex<Connection> }
impl ActionJournal {
    pub fn open(path: impl AsRef<Path>) -> rusqlite::Result<Self> {
        if let Some(parent) = path.as_ref().parent() { let _ = std::fs::create_dir_all(parent); }
        let conn = Connection::open(path)?;
        conn.pragma_update(None, "journal_mode", "WAL")?;
        conn.pragma_update(None, "synchronous", "FULL")?;
        conn.execute_batch("CREATE TABLE IF NOT EXISTS actions(id TEXT PRIMARY KEY, created INTEGER NOT NULL, updated INTEGER NOT NULL, status TEXT NOT NULL, payload TEXT NOT NULL)")?;
        Ok(Self { conn: std::sync::Mutex::new(conn) })
    }
    pub fn pending(&self, key: ProcessKey, name: String, enabled: bool, prior: EcoQosState) -> rusqlite::Result<ActionJournalEntry> {
        self.pending_action(
            ActionKind::SetEcoQos { target: key, target_name: name, enabled },
            SafetyTier::Safe,
            Some(prior),
        )
    }
    pub fn pending_action(&self, action: ActionKind, safety_tier: SafetyTier, prior_eco_qos: Option<EcoQosState>) -> rusqlite::Result<ActionJournalEntry> {
        let id = uuid::Uuid::new_v4().to_string(); let now = now_ms();
        let entry = ActionJournalEntry { id, created_at_ms: now, updated_at_ms: now, safety_tier, status: JournalStatus::Pending, action, prior_eco_qos, error: None, drift_note: None };
        self.store(&entry)?; Ok(entry)
    }
    pub fn pending_suspend(&self, key: ProcessKey, name: String, suspended: bool) -> rusqlite::Result<ActionJournalEntry> {
        self.pending_action(
            ActionKind::SuspendProcess { target: key, target_name: name, suspended },
            SafetyTier::Disruptive,
            None,
        )
    }
    pub fn pending_kill(&self, key: ProcessKey, name: String, kill_tree: bool) -> rusqlite::Result<ActionJournalEntry> {
        self.pending_action(
            ActionKind::KillProcess { target: key, target_name: name, kill_tree },
            SafetyTier::Disruptive,
            None,
        )
    }
    pub fn pending_gaming_posture(&self, enabled: bool, affected_count: usize) -> rusqlite::Result<ActionJournalEntry> {
        self.pending_action(
            ActionKind::GamingPosture { enabled, affected_count },
            SafetyTier::Safe,
            None,
        )
    }
    pub fn update(&self, mut e: ActionJournalEntry, status: JournalStatus, error: Option<String>, drift_note: Option<String>) -> rusqlite::Result<ActionJournalEntry> {
        e.updated_at_ms = now_ms(); e.status = status; e.error = error; e.drift_note = drift_note; self.store(&e)?; Ok(e)
    }
    fn store(&self, e: &ActionJournalEntry) -> rusqlite::Result<()> {
        self.conn.lock().unwrap().execute("INSERT INTO actions(id,created,updated,status,payload) VALUES(?1,?2,?3,?4,?5) ON CONFLICT(id) DO UPDATE SET updated=excluded.updated,status=excluded.status,payload=excluded.payload", params![e.id,e.created_at_ms as i64,e.updated_at_ms as i64,format!("{:?}",e.status),serde_json::to_string(e).unwrap()])?; Ok(())
    }
    pub fn list(&self, limit: u32) -> rusqlite::Result<Vec<ActionJournalEntry>> {
        let conn=self.conn.lock().unwrap(); let mut stmt=conn.prepare("SELECT payload FROM actions ORDER BY created DESC LIMIT ?1")?;
        stmt.query_map([limit], |r| r.get::<_,String>(0))?.map(|row| row.and_then(|s| serde_json::from_str(&s).map_err(|e| rusqlite::Error::FromSqlConversionFailure(0,rusqlite::types::Type::Text,Box::new(e))))).collect()
    }
    pub fn get(&self, id: &str) -> rusqlite::Result<Option<ActionJournalEntry>> {
        let conn = self.conn.lock().unwrap();
        conn.query_row("SELECT payload FROM actions WHERE id=?1", [id], |r| r.get::<_, String>(0))
            .optional()?
            .map(|s| serde_json::from_str(&s).map_err(|e| rusqlite::Error::FromSqlConversionFailure(0, rusqlite::types::Type::Text, Box::new(e))))
            .transpose()
    }
    pub fn reconcile_pending(&self) {
        if let Ok(entries)=self.list(10000) { for e in entries.into_iter().filter(|e| e.status==JournalStatus::Pending) { let _=self.update(e,JournalStatus::DriftDetected,Some("interrupted pending action was not replayed".into()),Some("startup found an ambiguous mutation; live reconciliation is required".into())); } }
    }
    pub fn checkpoint_and_close(&self) { if let Ok(conn)=self.conn.lock() { let _=conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE)"); } }
}
fn now_ms() -> u64 { std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_millis() as u64 }

#[cfg(test)] mod tests {
    use super::*;
    #[test] fn pending_is_reconciled_without_replay() {
        let path=std::env::temp_dir().join(format!("overlord-journal-{}.db",uuid::Uuid::new_v4()));
        let journal=ActionJournal::open(&path).unwrap();
        let pending=journal.pending(ProcessKey{pid:999999,creation_time_100ns:7},"test.exe".into(),true,EcoQosState::Normal).unwrap();
        journal.reconcile_pending();
        let rows=journal.list(10).unwrap();assert_eq!(rows.len(),1);assert_eq!(rows[0].id,pending.id);assert_eq!(rows[0].status,JournalStatus::DriftDetected);
        drop(journal);let _=std::fs::remove_file(&path);let _=std::fs::remove_file(path.with_extension("db-wal"));let _=std::fs::remove_file(path.with_extension("db-shm"));
    }
}
