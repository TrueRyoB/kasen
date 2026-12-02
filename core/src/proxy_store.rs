//! Proxy-local vocabulary store (design/idea/expression.md §1): per-reminder
//! attributes that deliberately never round-trip to CloudKit -- exception
//! classes (時報/習慣), ritual groups, 目的, parent links (分解), environment
//! tags -- plus the notifier's own persistent bookkeeping (the notified set,
//! so a restart doesn't re-fire every overdue card, and the weekly
//! meta-reminder timestamp). Card *bodies* live in CloudKit; only their extra
//! meaning lives here. That split-brain is by design (user-interaction §5),
//! so `backup_to_documents` keeps a small generational backup in the user's
//! Documents folder as the loss insurance (expression §1).

use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use anyhow::{Context, Result};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

#[derive(Debug, Default, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProxyMeta {
    /// Exception class overriding the field-derived default classification:
    /// `"signal"` (時報 -- no task, dies after firing) or `"habit"` (習慣).
    /// Absent = a plain task (the default derived from CloudKit fields).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cls: Option<String>,
    /// Ritual group id linking one event card to its N time-point cards.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub group: Option<String>,
    /// 目的 -- inherited into successor/child cards so the chain of tasks
    /// stays attached to why it exists.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub purpose: Option<String>,
    /// Parent reminder id (分解). One level only -- not a dependency graph.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent: Option<String>,
    /// Environment tag (家 / PC / 外出 / スーツ ...) -- batching material.
    /// Superseded (U3/U4, 2026-08-01): attributes now live as `[key]` meta
    /// tags inside the card title (iOS-visible, survives store loss); this
    /// field is kept only for backward compatibility of stored files.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub env: Option<String>,
    /// upcoming 専用(U1/U2): 発火時にタスクカードを産み込む先のリスト id。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_list: Option<String>,
    /// upcoming 専用: 繰り返し間隔(日)。None/0 = 一回きり(発火後に完了)。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub repeat_days: Option<i64>,
    /// upcoming 専用: 産んだカードに付ける締切 = 発火日 + このオフセット(日)。
    /// None = 締切不明のまま産む。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub due_offset_days: Option<i64>,
    /// Optional, user-assigned cognitive effort on a three-point scale:
    /// 1 = light, 2 = medium, 3 = heavy. This deliberately remains local so
    /// opening the same reminder in iOS never changes its text or priority.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cognitive_load: Option<u8>,
}

impl ProxyMeta {
    pub fn is_empty(&self) -> bool {
        self.cls.is_none()
            && self.group.is_none()
            && self.purpose.is_none()
            && self.parent.is_none()
            && self.env.is_none()
            && self.target_list.is_none()
            && self.repeat_days.is_none()
            && self.due_offset_days.is_none()
            && self.cognitive_load.is_none()
    }
}

/// The locally-resumable state of the dashboard's Task Plate. This is kept
/// alongside the other proxy-local settings rather than in CloudKit: a plate
/// is a short-lived plan for this PC, not a change to an iCloud reminder.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskPlate {
    /// Ordered reminder ids. The first id is the current task while running.
    #[serde(default)]
    pub task_ids: Vec<String>,
    /// The duration selected when the user declared the session.
    pub duration_minutes: u32,
    /// Optional environment/tag selected for the session.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub environment: Option<String>,
    /// Either `"compose"` (the user is arranging the plate) or `"run"`.
    pub phase: String,
    /// Number of tasks completed in the current run before it was saved.
    #[serde(default)]
    pub completed_count: u32,
}

#[derive(Debug, Default, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProxyStore {
    #[serde(default)]
    pub meta: HashMap<String, ProxyMeta>,
    /// Reminder ids that already produced a Windows notification.
    #[serde(default)]
    pub notified: HashSet<String>,
    /// Time-sensitive reminders the user has explicitly seen. Acknowledging
    /// one is a local UI action only; it never completes or modifies the
    /// underlying iCloud reminder.
    #[serde(default)]
    pub acknowledged: HashSet<String>,
    /// UTC minute in which a time-sensitive toast was last delivered. This
    /// limits a burst of simultaneous reminders to one system notification.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_notification_minute: Option<i64>,
    /// Last time the weekly "締切不明の課題がN件" meta-reminder fired.
    #[serde(default)]
    pub last_meta_reminder: Option<DateTime<Utc>>,
    /// Registered attribute keys (U4): the vocabulary offered by the tag
    /// picker / session declaration. The tags themselves live in card
    /// titles as `[key]`; only the *vocabulary* is local. Seeded once with
    /// defaults on first run -- afterwards this file is the single source
    /// of truth (hand-editable).
    #[serde(default)]
    pub env_keys: Vec<String>,
    /// Lists excluded from the dashboard aggregation (メモ系など、タスクに
    /// 対応しないリスト)。サイドバーのアイコンクリックでトグルされる。
    #[serde(default)]
    pub excluded_lists: HashSet<String>,
    /// In-progress Task Plate. This remains local to the PC and is cleared
    /// only when the user explicitly abandons or finishes it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub task_plate: Option<TaskPlate>,
    /// Prevents repeatedly showing the one-time Windows taskbar-pinning hint.
    #[serde(default)]
    pub taskbar_pin_prompt_shown: bool,
}

fn store_path(dir: &Path) -> PathBuf {
    dir.join("proxy_store.json")
}

/// Missing/corrupt file = start fresh, matching session_store's stance.
pub fn load(dir: &Path) -> ProxyStore {
    fs::read_to_string(store_path(dir))
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

pub fn save(dir: &Path, store: &ProxyStore) -> Result<()> {
    let json = serde_json::to_string_pretty(store)?;
    fs::write(store_path(dir), json).context("failed to write proxy_store.json")
}

/// The store has two writers (Tauri commands on the UI side, the background
/// poller) doing load-modify-save cycles; this process-wide lock keeps those
/// cycles atomic so neither writer clobbers the other's fields.
static STORE_LOCK: Mutex<()> = Mutex::new(());

pub fn with_store<T>(dir: &Path, f: impl FnOnce(&mut ProxyStore) -> T) -> Result<T> {
    let _guard = STORE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let mut store = load(dir);
    let out = f(&mut store);
    save(dir, &store)?;
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::{ProxyMeta, ProxyStore, TaskPlate};

    #[test]
    fn task_plate_round_trips_as_local_store_data() {
        let store = ProxyStore {
            task_plate: Some(TaskPlate {
                task_ids: vec!["first".into(), "second".into()],
                duration_minutes: 60,
                environment: Some("PC".into()),
                phase: "run".into(),
                completed_count: 1,
            }),
            ..ProxyStore::default()
        };

        let restored: ProxyStore = serde_json::from_str(&serde_json::to_string(&store).unwrap()).unwrap();
        let plate = restored.task_plate.expect("task plate should be retained");
        assert_eq!(plate.task_ids.len(), 2);
        assert_eq!(plate.task_ids[0], "first");
        assert_eq!(plate.task_ids[1], "second");
        assert_eq!(plate.duration_minutes, 60);
        assert_eq!(plate.environment.as_deref(), Some("PC"));
        assert_eq!(plate.phase, "run");
        assert_eq!(plate.completed_count, 1);
    }

    #[test]
    fn older_store_without_retention_fields_still_loads() {
        let store: ProxyStore = serde_json::from_str("{\"meta\":{}}").unwrap();
        assert!(store.task_plate.is_none());
        assert!(!store.taskbar_pin_prompt_shown);
        assert!(store.acknowledged.is_empty());
    }

    #[test]
    fn acknowledgement_and_cognitive_load_remain_local_store_data() {
        let mut store = ProxyStore::default();
        store.acknowledged.insert("arrived".into());
        store.meta.insert(
            "task".into(),
            ProxyMeta {
                cognitive_load: Some(3),
                ..ProxyMeta::default()
            },
        );

        let restored: ProxyStore = serde_json::from_str(&serde_json::to_string(&store).unwrap()).unwrap();
        assert!(restored.acknowledged.contains("arrived"));
        assert_eq!(restored.meta["task"].cognitive_load, Some(3));
    }
}

const BACKUP_KEEP: usize = 5;

/// Generational startup backup into `Documents\reminder-proxy-client\`
/// (keeps the newest `BACKUP_KEEP`). Returns the created path, or `None`
/// when there is nothing to back up yet.
pub fn backup_to_documents(dir: &Path) -> Result<Option<PathBuf>> {
    let src = store_path(dir);
    if !src.exists() {
        return Ok(None);
    }
    let user_dirs = directories::UserDirs::new().context("could not resolve user directories")?;
    let docs = user_dirs
        .document_dir()
        .context("could not resolve the Documents directory")?;
    let target_dir = docs.join("reminder-proxy-client");
    fs::create_dir_all(&target_dir).context("failed to create backup directory")?;

    let stamp = Utc::now().format("%Y%m%d-%H%M%S");
    let dest = target_dir.join(format!("proxy_store.{stamp}.json"));
    fs::copy(&src, &dest).context("failed to copy proxy store backup")?;

    // Prune old generations (lexicographic order == chronological order,
    // because the stamp format is fixed-width year-first).
    let mut backups: Vec<PathBuf> = fs::read_dir(&target_dir)?
        .filter_map(|e| e.ok())
        .map(|e| e.path())
        .filter(|p| {
            p.file_name()
                .and_then(|n| n.to_str())
                .is_some_and(|n| n.starts_with("proxy_store.") && n.ends_with(".json"))
        })
        .collect();
    backups.sort();
    while backups.len() > BACKUP_KEEP {
        let oldest = backups.remove(0);
        let _ = fs::remove_file(oldest);
    }
    Ok(Some(dest))
}
