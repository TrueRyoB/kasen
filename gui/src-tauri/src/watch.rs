//! Background axis-reading notifier (design/idea/expression.md §3), evolved
//! from the original due-reminder poller. Apple exposes no push mechanism
//! for Reminders, so polling is the only way to fire while the app runs --
//! it survives window-hide (see `lib.rs`'s `CloseRequested` handler).
//!
//! What "reading the axes" means here (v1):
//! - all-day due dates are deadlines (締切) and NEVER ring -- only timed
//!   dates (発火時刻) do;
//! - the notified set persists in the proxy store, so a restart doesn't
//!   re-fire every overdue card;
//! - fired signal cards (時報/儀式の時点, proxy-local `cls == "signal"`)
//!   are auto-completed afterward (衝突C: 完了扱い, reversible);
//! - a weekly meta-reminder reports how many deadline-less tasks are
//!   sitting in the backlog (漏れない保証の時間側).
//!
//! Deferred (recorded in handan/0033): sub-poll-interval precise timers and
//! habit-rhythm periodic prompts.

use std::sync::Arc;
use std::time::Duration;

use reminder_core::{notify, proxy_store, reminders::RemindersService, session_store};
use tauri::{AppHandle, Emitter, Manager};

const POLL_INTERVAL: Duration = Duration::from_secs(300);
const META_REMINDER_EVERY_DAYS: i64 = 7;

pub fn spawn(app: AppHandle, reminders: Arc<RemindersService>) {
    tauri::async_runtime::spawn(async move {
        loop {
            match check_due_reminders(&app, &reminders).await {
                Ok(result) => {
                    if result.count > 0 {
                        tracing::info!(count = result.count, "sent notifications");
                    }
                    // Lets the frontend re-fetch the currently open view so a
                    // reminder that just fired (or a signal card that was
                    // auto-completed) shows its new state without a manual
                    // reselect.
                    if result.count > 0 {
                        let _ = app.emit("reminders-changed", ());
                    }
                    tokio::time::sleep(next_poll_delay(result.next_due)).await;
                }
                Err(e) => {
                    tracing::warn!(error = %e, "polling for due reminders failed");
                    tokio::time::sleep(POLL_INTERVAL).await;
                }
            }
        }
    });
}

struct PollResult {
    count: usize,
    next_due: Option<chrono::DateTime<chrono::Utc>>,
}

/// Once a poll knows a reminder's ring time, sleep until that instant instead
/// of letting the next five-minute poll make its notification late.
fn next_poll_delay(next_due: Option<chrono::DateTime<chrono::Utc>>) -> Duration {
    let Some(due) = next_due else { return POLL_INTERVAL };
    let until_due = (due - chrono::Utc::now())
        .to_std()
        .unwrap_or_else(|_| Duration::from_secs(0));
    until_due.min(POLL_INTERVAL)
}

fn notification_body(due: chrono::DateTime<chrono::Utc>) -> String {
    due.with_timezone(&chrono::Local)
        .format("%Y-%m-%d %H:%M")
        .to_string()
}

/// Spoiler titles must not leak through the operating system's notification
/// history. Keep the visible length so the notification remains deliberately
/// opaque without changing its visual weight.
fn notification_title(title: &str) -> String {
    if let Some(visible_title) = remove_global_spoiler_marker(title) {
        return "*".repeat(visible_title.trim().chars().count());
    }
    mask_inline_spoilers(title)
}

/// The frontend accepts both `||spoiler||` (including whitespace inside the
/// delimiters) and `[spoiler]` as a whole-card privacy marker.
fn remove_global_spoiler_marker(title: &str) -> Option<String> {
    let normalized = title.to_ascii_lowercase();
    if let Some(start) = normalized.find("[spoiler]") {
        let end = start + "[spoiler]".len();
        let mut without_marker = title.to_string();
        without_marker.replace_range(start..end, "");
        return Some(without_marker);
    }

    let mut cursor = 0;
    while let Some(relative_start) = normalized[cursor..].find("||") {
        let start = cursor + relative_start;
        let content_start = start + 2;
        let Some(relative_end) = normalized[content_start..].find("||") else { break };
        let end = content_start + relative_end;
        if normalized[content_start..end].trim() == "spoiler" {
            let mut without_marker = title.to_string();
            without_marker.replace_range(start..end + 2, "");
            return Some(without_marker);
        }
        cursor = end + 2;
    }
    None
}

/// Inline spoiler spans conceal only their tagged content, retaining the
/// surrounding title so notifications remain useful without leaking text.
fn mask_inline_spoilers(title: &str) -> String {
    let mut result = String::with_capacity(title.len());
    let mut remainder = title;
    while let Some(start) = remainder.find("||") {
        let (before, after_start) = remainder.split_at(start);
        let hidden = &after_start[2..];
        let Some(end) = hidden.find("||") else {
            result.push_str(remainder);
            return result;
        };
        result.push_str(before);
        result.push_str(&"*".repeat(hidden[..end].chars().count()));
        remainder = &hidden[end + 2..];
    }
    result.push_str(remainder);
    result
}

fn send_due_notification(
    app: &AppHandle,
    reminder_id: String,
    title: &str,
    _list_title: &str,
    due: chrono::DateTime<chrono::Utc>,
) -> anyhow::Result<()> {
    let app = app.clone();
    notify::send_with_activation(&notification_title(title), &notification_body(due), move || {
        if let Some(window) = app.get_webview_window("main") {
            let _ = window.unminimize();
            let _ = window.show();
            let _ = window.set_focus();
        }
        let _ = app.emit("reminder-arrived", reminder_id.clone());
    })
}

fn send_due_notification_once_per_minute(
    app: &AppHandle,
    reminder_id: String,
    title: &str,
    list_title: &str,
    due: chrono::DateTime<chrono::Utc>,
) -> anyhow::Result<bool> {
    let dir = session_store::data_dir()?;
    let minute = chrono::Utc::now().timestamp().div_euclid(60);
    let should_send = proxy_store::with_store(&dir, |store| {
        if store.last_notification_minute == Some(minute) {
            false
        } else {
            store.last_notification_minute = Some(minute);
            true
        }
    })?;
    if should_send {
        send_due_notification(app, reminder_id, title, list_title, due)?;
    }
    Ok(should_send)
}

/// Reminders created in this app are already known locally, so schedule them
/// immediately instead of waiting for the next CloudKit poll. This is what
/// protects a reminder created less than one poll interval before it rings.
pub fn schedule_created_reminder(app: AppHandle, reminder: reminder_core::reminders::Reminder) {
    let Some(due) = reminder.due_date else { return };
    if reminder.all_day || reminder.completed {
        return;
    }
    tauri::async_runtime::spawn(async move {
        let delay = (due - chrono::Utc::now()).to_std().unwrap_or_default();
        tokio::time::sleep(delay).await;
        let dir = match session_store::data_dir() {
            Ok(dir) => dir,
            Err(error) => {
                tracing::warn!(error = %error, "could not locate local store for scheduled reminder");
                return;
            }
        };
        if proxy_store::load(&dir).notified.contains(&reminder.id) {
            return;
        }
        if let Err(error) = send_due_notification_once_per_minute(&app, reminder.id.clone(), &reminder.title, "Reminders", due) {
            tracing::warn!(error = %error, id = %reminder.id, "scheduled notification delivery failed");
            return;
        }
        if let Err(error) = proxy_store::with_store(&dir, |store| {
            store.notified.insert(reminder.id.clone());
        }) {
            tracing::warn!(error = %error, "could not record scheduled notification");
        }
        let _ = app.emit("reminders-changed", ());
    });
}

async fn check_due_reminders(app: &AppHandle, reminders: &RemindersService) -> anyhow::Result<PollResult> {
    let dir = session_store::data_dir()?;
    let store = proxy_store::load(&dir);

    // Incremental list fetch (same ListCache as `list_lists`) -- the old
    // `lists()` call replayed the account's entire change history every 5
    // minutes (~30s measured on a busy account, see QA-A).
    let mut cache = session_store::load_list_cache(&dir);
    let lists = reminders.lists_cached(&mut cache).await?;
    if let Err(e) = session_store::save_list_cache(&dir, &cache) {
        tracing::warn!(error = %e, "failed to persist list cache from poller");
    }

    let now = chrono::Utc::now();
    let mut newly_notified: Vec<String> = Vec::new();
    let mut due_notifications: Vec<(String, String, String, chrono::DateTime<chrono::Utc>)> = Vec::new();
    let mut fired_signals: Vec<reminder_core::reminders::Reminder> = Vec::new();
    let mut deadline_less_tasks = 0usize;
    let mut next_due: Option<chrono::DateTime<chrono::Utc>> = None;

    // U1/U2: "upcoming" という名のリストは待機庫。カードは通知の対象外で、
    // 期日到来で行き先リストへ実カードを産む(process_upcoming)。
    let upcoming_id = lists
        .iter()
        .find(|l| l.title.trim().eq_ignore_ascii_case("upcoming"))
        .map(|l| l.id.clone());

    for list in &lists {
        if Some(&list.id) == upcoming_id.as_ref() {
            continue;
        }
        let items = reminders.list_reminders(&list.id, false).await?;
        for r in items {
            if r.completed {
                continue;
            }
            let meta = store.meta.get(&r.id);
            let cls = meta.and_then(|m| m.cls.as_deref());

            // 集計除外リスト(メモ系)の課題は週次メタリマインドの残高に数えない
            if r.due_date.is_none() && cls.is_none() && !store.excluded_lists.contains(&list.id) {
                deadline_less_tasks += 1;
            }

            let Some(due) = r.due_date else { continue };
            // 終日=締切: pull-side sorting material only. Never ring.
            if r.all_day {
                continue;
            }
            if due > now && !store.notified.contains(&r.id) {
                next_due = Some(next_due.map_or(due, |known| known.min(due)));
            }
            if due <= now && !store.notified.contains(&r.id) {
                newly_notified.push(r.id.clone());
                due_notifications.push((r.id.clone(), r.title.clone(), list.title.clone(), due));
                if cls == Some("signal") {
                    fired_signals.push(r);
                }
            }
        }
    }

    if let Some((id, title, list_title, due)) = due_notifications.first() {
        let summary = if due_notifications.len() == 1 {
            title.clone()
        } else {
            format!("{} reminders need attention", due_notifications.len())
        };
        let _ = send_due_notification_once_per_minute(app, id.clone(), &summary, list_title, due.to_owned())?;
    }

    // 衝突C: fired signal cards die by completion (reversible; they sink
    // into iOS's completed section rather than being deleted).
    let mut completed = 0usize;
    for mut r in fired_signals {
        r.completed = true;
        match reminders.update(&r).await {
            Ok(_) => completed += 1,
            Err(e) => tracing::warn!(error = %e, id = %r.id, "failed to auto-complete signal card"),
        }
    }

    // U1/U2: upcoming の発火処理。
    let mut spawned = 0usize;
    if let Some(up_id) = &upcoming_id {
        match process_upcoming(reminders, up_id, &store, now).await {
            Ok(n) => spawned = n,
            Err(e) => tracing::warn!(error = %e, "processing upcoming list failed"),
        }
    }

    // 漏れない保証(時間側): weekly nudge back to the reference surface.
    let meta_due = store
        .last_meta_reminder
        .map(|t| (now - t).num_days() >= META_REMINDER_EVERY_DAYS)
        .unwrap_or(true);
    let mut meta_fired = false;
    if meta_due && deadline_less_tasks > 0 {
        notify::send(
            "今週の見直し",
            &format!("締切不明の課題が{deadline_less_tasks}件あります。ダッシュボードで皿に混ぜましょう。"),
        )?;
        meta_fired = true;
    }

    if !newly_notified.is_empty() || meta_fired {
        let count = newly_notified.len();
        proxy_store::with_store(&dir, move |s| {
            s.notified.extend(newly_notified);
            if meta_fired {
                s.last_meta_reminder = Some(now);
            }
        })?;
        return Ok(PollResult {
            count: count + completed + spawned + usize::from(meta_fired),
            next_due,
        });
    }
    Ok(PollResult {
        count: completed + spawned,
        next_due,
    })
}

/// U1/U2 (design/artist/dashboard.md 未決事項の解決, 2026-08-01):
/// upcoming リストのカードは「開始可能時間つきのタスク定義」。期日が到来
/// したら、行き先リスト(ローカル meta の target_list)へ実カードを産む。
/// 繰り返し(repeat_days)があれば自分の期日を次回へ進めて待機庫に残り、
/// なければ完了して消化される。産むカードの締切は 発火日+due_offset_days
/// (未設定なら締切不明のまま)。習慣系はこのループで実現される。
async fn process_upcoming(
    reminders: &RemindersService,
    upcoming_list_id: &str,
    store: &reminder_core::proxy_store::ProxyStore,
    now: chrono::DateTime<chrono::Utc>,
) -> anyhow::Result<usize> {
    let items = reminders.list_reminders(upcoming_list_id, false).await?;
    let mut spawned = 0usize;
    for r in items {
        if r.completed {
            continue;
        }
        let Some(due) = r.due_date else { continue };
        if due > now {
            continue;
        }
        let meta = store.meta.get(&r.id);
        let Some(target) = meta.and_then(|m| m.target_list.clone()) else {
            tracing::warn!(id = %r.id, "upcoming card has no target list; skipping");
            continue;
        };
        let offset = meta.and_then(|m| m.due_offset_days);
        let spawn_due = offset.map(|d| due + chrono::Duration::days(d));
        // The source must be re-armed or completed after the child is made.
        // If that update fails, immediately soft-delete the child so the next
        // poll cannot create another visible duplicate from the same source.
        // This compensating action preserves the existing create-first flow:
        // a transient failure creating the child never consumes the source.
        let created = reminders
            .create(
                &target,
                &r.title,
                &r.desc,
                r.priority,
                false,
                spawn_due,
                spawn_due.is_some(), // 締切は終日=鳴らない担体で持つ
            )
            .await?;

        let repeat = meta.and_then(|m| m.repeat_days).unwrap_or(0);
        let mut card = r.clone();
        if repeat > 0 {
            // 次回へ再装填(取り逃した分を now を跨ぐまで進める)
            let mut next = due;
            while next <= now {
                next += chrono::Duration::days(repeat);
            }
            card.due_date = Some(next);
        } else {
            card.completed = true;
        }
        if let Err(e) = reminders.update(&card).await {
            tracing::warn!(error = %e, id = %card.id, "failed to re-arm/complete upcoming card; removing spawned card to prevent a duplicate");
            if let Err(cleanup_error) = reminders.delete(&created).await {
                tracing::error!(
                    error = %cleanup_error,
                    created_id = %created.id,
                    source_id = %card.id,
                    "failed to remove spawned card after source re-arm failure; a duplicate may require manual cleanup"
                );
            }
            continue;
        }
        spawned += 1;
    }
    Ok(spawned)
}

#[cfg(test)]
mod tests {
    use super::notification_title;

    #[test]
    fn notification_title_masks_spoiler_content_at_its_visible_length() {
        assert_eq!(notification_title("||spoiler|| Buy milk"), "********");
        assert_eq!(notification_title("[spoiler]秘密"), "**");
        assert_eq!(notification_title("Call ||the doctor||"), "Call **********");
        assert_eq!(notification_title("|| spoiler || todo"), "****");
    }

    #[test]
    fn notification_title_keeps_ordinary_titles() {
        assert_eq!(notification_title("Stand-up"), "Stand-up");
    }
}
