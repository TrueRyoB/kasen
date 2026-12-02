//! Tauri commands for the login flow (GUI-3). Deciding *when* to show a
//! password/2FA prompt is the frontend's job (a Sheet Modal); these commands
//! only do the network/state work that `reminder_core::bootstrap`/`auth`
//! already expose, mirroring the CLI's `ensure_login` but without any
//! blocking stdin prompts.

use std::sync::atomic::Ordering;
use std::sync::Arc;

use chrono::{DateTime, Utc};
use reminder_core::proxy_store::{self, ProxyMeta, ProxyStore, TaskPlate};
use reminder_core::reminders::{Reminder, RemindersList};
use reminder_core::{auth, bootstrap, reminders, session_store};
use serde::Serialize;
use tauri::{AppHandle, State};

use crate::state::{AppState, AuthState};

#[derive(Serialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum LoginResult {
    Complete,
    TwoFactorRequired,
}

/// Read back a previously persisted Apple ID, if any, so the frontend can
/// attempt a silent `try_resume` on startup without asking the user to type
/// their email in again every launch (the CLI sidesteps this by requiring
/// `--apple-id` on every invocation; a GUI has no such argument).
#[tauri::command]
pub fn get_persisted_apple_id() -> Option<String> {
    let dir = session_store::data_dir().ok()?;
    session_store::load_auth_state(&dir).apple_id
}

/// Attempt to resume a previously persisted session with no user
/// interaction. `false` means there's nothing to resume, or Apple rejected
/// it -- the frontend should fall back to showing the login Sheet.
#[tauri::command]
pub async fn try_resume(
    apple_id: String,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<bool, String> {
    let start = std::time::Instant::now();
    let resumed = bootstrap::try_resume_session(&apple_id)
        .await
        .map_err(|e| e.to_string())?;
    tracing::info!(elapsed_ms = start.elapsed().as_millis(), "try_resume (network)");

    let Some((http, client_id, account_data)) = resumed else {
        return Ok(false);
    };

    make_ready(&app, &state, http, &client_id, &account_data)
        .await
        .map_err(|e| e.to_string())?;
    Ok(true)
}

#[tauri::command]
pub async fn login(
    apple_id: String,
    password: String,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<LoginResult, String> {
    let mut client = auth::AppleAuthClient::new(&apple_id).map_err(|e| e.to_string())?;
    let outcome = client.login(&password).await.map_err(|e| e.to_string())?;

    match outcome {
        auth::LoginOutcome::Complete(data) => {
            let http = client.http_client();
            let client_id = client.client_id().to_string();
            persist_session(&client).map_err(|e| e.to_string())?;
            make_ready(&app, &state, http, &client_id, &data)
                .await
                .map_err(|e| e.to_string())?;
            Ok(LoginResult::Complete)
        }
        auth::LoginOutcome::TwoFactorRequired => {
            let mut guard = state.auth.lock().await;
            *guard = AuthState::AwaitingTwoFactor {
                client: Box::new(client),
            };
            Ok(LoginResult::TwoFactorRequired)
        }
    }
}

#[tauri::command]
pub async fn submit_two_factor_code(
    code: String,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let mut client = {
        let mut guard = state.auth.lock().await;
        match std::mem::replace(&mut *guard, AuthState::LoggedOut) {
            AuthState::AwaitingTwoFactor { client } => client,
            other => {
                *guard = other;
                return Err("2FAコードの入力は待機していません".to_string());
            }
        }
    };

    if let Err(error) = client.validate_trusted_device_code(&code).await {
        // A mistyped or temporarily rejected 2FA code is recoverable. Keep
        // the in-memory challenge client so the user can submit another code
        // instead of being stranded on a form with no active auth state.
        let mut guard = state.auth.lock().await;
        *guard = AuthState::AwaitingTwoFactor { client };
        return Err(error.to_string());
    }
    let data = match client.trust_session().await {
        Ok(data) => data,
        Err(error) => {
            let mut guard = state.auth.lock().await;
            *guard = AuthState::AwaitingTwoFactor { client };
            return Err(error.to_string());
        }
    };

    let http = client.http_client();
    let client_id = client.client_id().to_string();
    persist_session(&client).map_err(|e| e.to_string())?;
    make_ready(&app, &state, http, &client_id, &data)
        .await
        .map_err(|e| e.to_string())?;
    Ok(())
}

/// Every list/CRUD command needs the same "give me the active
/// `RemindersService` or a clear error" step; the lock is dropped before
/// returning so the (potentially slow) network call afterward doesn't hold
/// it -- `Arc::clone` is cheap and `RemindersService` needs no lock itself
/// (every method is `&self`).
async fn reminders_service(state: &State<'_, AppState>) -> Result<Arc<reminders::RemindersService>, String> {
    let guard = state.auth.lock().await;
    guard
        .reminders()
        .cloned()
        .ok_or_else(|| "ログインしていません".to_string())
}

/// Uses the persisted `ListCache` (see QA-A / handan/0025) so this is an
/// incremental diff against CloudKit after the first call, rather than a
/// full replay of the account's entire List change history every time --
/// that replay was measured at ~30s on an account with a lot of history,
/// the dominant cost in the whole app's cold-start load time.
#[tauri::command]
pub async fn list_lists(state: State<'_, AppState>) -> Result<Vec<RemindersList>, String> {
    let start = std::time::Instant::now();
    let reminders = reminders_service(&state).await?;
    let dir = session_store::data_dir().map_err(|e| e.to_string())?;
    let mut cache = session_store::load_list_cache(&dir);

    let result = reminders.lists_cached(&mut cache).await.map_err(|e| e.to_string());
    if result.is_ok() {
        if let Err(e) = session_store::save_list_cache(&dir, &cache) {
            tracing::warn!(error = %e, "failed to persist list cache");
        }
    }
    tracing::info!(
        elapsed_ms = start.elapsed().as_millis(),
        cached_lists = cache.records.len(),
        "list_lists (incremental)"
    );
    result
}

#[tauri::command]
pub async fn list_reminders(
    list_id: String,
    include_completed: bool,
    state: State<'_, AppState>,
) -> Result<Vec<Reminder>, String> {
    let start = std::time::Instant::now();
    let reminders = reminders_service(&state).await?;
    let result = reminders
        .list_reminders(&list_id, include_completed)
        .await
        .map_err(|e| e.to_string());
    tracing::info!(
        elapsed_ms = start.elapsed().as_millis(),
        list_id = %list_id,
        "list_reminders (network)"
    );
    result
}

#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn create_reminder(
    list_id: String,
    title: String,
    notes: String,
    priority: i64,
    flagged: bool,
    due_date: Option<DateTime<Utc>>,
    all_day: bool,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<Reminder, String> {
    let reminders = reminders_service(&state).await?;
    let created = reminders
        .create(&list_id, &title, &notes, priority, flagged, due_date, all_day)
        .await
        .map_err(|e| e.to_string())?;
    crate::watch::schedule_created_reminder(app, created.clone());
    Ok(created)
}

/// Whole proxy-local store (per-card meta + notifier bookkeeping) in one
/// read -- the frontend joins it against CloudKit cards by reminder id.
#[tauri::command]
pub fn get_proxy_store() -> Result<ProxyStore, String> {
    let dir = session_store::data_dir().map_err(|e| e.to_string())?;
    Ok(proxy_store::load(&dir))
}

/// Save the active Task Plate locally. The reminders themselves remain in
/// CloudKit; this only retains the user's ordered, PC-local focus plan.
#[tauri::command]
pub fn set_task_plate(task_plate: TaskPlate) -> Result<(), String> {
    let dir = session_store::data_dir().map_err(|e| e.to_string())?;
    proxy_store::with_store(&dir, |store| {
        store.task_plate = Some(task_plate);
    })
    .map_err(|e| e.to_string())
}

/// Remove a Task Plate after the user explicitly finishes or abandons it.
#[tauri::command]
pub fn clear_task_plate() -> Result<(), String> {
    let dir = session_store::data_dir().map_err(|e| e.to_string())?;
    proxy_store::with_store(&dir, |store| {
        store.task_plate = None;
    })
    .map_err(|e| e.to_string())
}

/// Mark a delivered time-sensitive reminder as seen in the local dashboard.
/// This is intentionally separate from `update_reminder`: acknowledgement is
/// not completion and must never write to the user's iCloud data.
#[tauri::command]
pub fn acknowledge_reminder(id: String) -> Result<(), String> {
    let dir = session_store::data_dir().map_err(|e| e.to_string())?;
    proxy_store::with_store(&dir, |store| {
        store.acknowledged.insert(id);
    })
    .map_err(|e| e.to_string())
}

/// Mark the one-time taskbar-pinning explanation as shown. Windows desktop
/// apps cannot silently pin themselves, so the UI provides instructions once.
#[tauri::command]
pub fn mark_taskbar_pin_prompt_shown() -> Result<(), String> {
    let dir = session_store::data_dir().map_err(|e| e.to_string())?;
    proxy_store::with_store(&dir, |store| {
        store.taskbar_pin_prompt_shown = true;
    })
    .map_err(|e| e.to_string())
}

/// Replace the registered attribute-key vocabulary (U4). The tags
/// themselves live in card titles as `[key]`; this list only feeds the
/// tag picker and the session declaration dropdown.
#[tauri::command]
pub fn set_env_keys(keys: Vec<String>) -> Result<(), String> {
    let dir = session_store::data_dir().map_err(|e| e.to_string())?;
    proxy_store::with_store(&dir, |store| {
        store.env_keys = keys;
    })
    .map_err(|e| e.to_string())
}

/// Toggle a list's exclusion from dashboard aggregation (メモ系リスト用)。
#[tauri::command]
pub fn set_list_excluded(list_id: String, excluded: bool) -> Result<(), String> {
    let dir = session_store::data_dir().map_err(|e| e.to_string())?;
    proxy_store::with_store(&dir, |store| {
        if excluded {
            store.excluded_lists.insert(list_id.clone());
        } else {
            store.excluded_lists.remove(&list_id);
        }
    })
    .map_err(|e| e.to_string())
}

/// Upsert one card's local meta. An all-`None` meta deletes the entry (the
/// card falls back to the field-derived default classification).
#[tauri::command]
pub fn set_proxy_meta(id: String, meta: ProxyMeta) -> Result<(), String> {
    let dir = session_store::data_dir().map_err(|e| e.to_string())?;
    proxy_store::with_store(&dir, |store| {
        if meta.is_empty() {
            store.meta.remove(&id);
        } else {
            store.meta.insert(id.clone(), meta);
        }
    })
    .map_err(|e| e.to_string())
}

/// A single unified path for every in-place edit (completed/title/notes/
/// priority/flagged/due date/list move), matching `RemindersService::update`
/// -- the frontend sends back the full `Reminder` it last fetched (carrying
/// `recordChangeTag` for CloudKit's optimistic-concurrency check) with
/// whichever fields it changed.
#[tauri::command]
pub async fn update_reminder(reminder: Reminder, state: State<'_, AppState>) -> Result<Reminder, String> {
    let reminders = reminders_service(&state).await?;
    reminders.update(&reminder).await.map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn delete_reminder(reminder: Reminder, state: State<'_, AppState>) -> Result<(), String> {
    let reminders = reminders_service(&state).await?;
    reminders.delete(&reminder).await.map_err(|e| e.to_string())
}

/// Rewrite a list's manual sort order (drag-reorder in edit mode). Takes the
/// full `RemindersList` (not just its id) because CloudKit's optimistic
/// concurrency check needs the list record's own `record_change_tag`.
#[tauri::command]
pub async fn reorder_list(
    list: RemindersList,
    new_order: Vec<String>,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let reminders = reminders_service(&state).await?;
    reminders
        .reorder(&list, &new_order)
        .await
        .map_err(|e| e.to_string())
}

async fn make_ready(
    app: &AppHandle,
    state: &State<'_, AppState>,
    http: reqwest::Client,
    client_id: &str,
    account_data: &serde_json::Value,
) -> anyhow::Result<()> {
    let service_root = bootstrap::reminders_service_root(account_data)?;
    let service = Arc::new(reminders::RemindersService::new(http, &service_root, client_id));
    {
        let mut guard = state.auth.lock().await;
        *guard = AuthState::Ready {
            reminders: service.clone(),
        };
    }
    // Guards against spawning a second poller if `make_ready` runs again
    // later in the same process (e.g. a manual re-login after the session
    // token expired) -- only the first successful login should start it.
    if state
        .watcher_started
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_ok()
    {
        crate::watch::spawn(app.clone(), service);
    }
    Ok(())
}

/// Persists cookies + Apple's session/trust tokens (DPAPI-sealed, see
/// `reminder_core::dpapi`) so a restart resumes without a prompt.
///
/// This deliberately does *not* stash the account password anywhere. An
/// earlier version wrote it to Windows Credential Manager to make a
/// fully-expired session re-login silently, but Credential Manager entries
/// are readable by any process running as the same user, and the password
/// grants the whole Apple account rather than just Reminders -- a bad trade
/// for a rare convenience, especially since a lapsed trust token means Apple
/// asks for a 2FA code anyway. `bootstrap::forget_stored_password` clears
/// anything the earlier version left behind.
fn persist_session(client: &auth::AppleAuthClient) -> anyhow::Result<()> {
    let dir = session_store::data_dir()?;
    bootstrap::persist_state(client, &dir)
}
