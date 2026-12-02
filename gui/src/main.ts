// Dashboard v2 frontend. レイアウト/見た目は design/draft/dashboard-prototype.html
// (Gate 2 承認)が正 -- Framework7 は不使用(固定配置ナビバーがカスタム要素を
// 隠す等、構造的に衝突するため全廃した。ユーザー裁定 2026-08-01)。
import "./styles.css";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

// Windows のライト/ダーク設定に追随(CSS 側は :root.dark 変数で対応)
function syncDarkMode(query: MediaQueryList | MediaQueryListEvent) {
  document.documentElement.classList.toggle("dark", query.matches);
}
const darkMediaQuery = window.matchMedia("(prefers-color-scheme: dark)");
syncDarkMode(darkMediaQuery);
darkMediaQuery.addEventListener("change", syncDarkMode);

type LoginResult = { status: "complete" | "two_factor_required" };

type RemindersList = {
  id: string;
  title: string;
  reminderIds: string[];
  recordChangeTag: string | null;
  colorHex: string | null;
  badgeEmblem: string | null;
};

type Reminder = {
  id: string;
  listId: string;
  title: string;
  desc: string;
  completed: boolean;
  dueDate: string | null;
  created: string | null;
  priority: number;
  flagged: boolean;
  allDay: boolean;
  deleted: boolean;
  recordChangeTag: string | null;
};

type AggregatedReminder = Reminder & { listTitle: string };

// Proxy-local vocabulary (expression §1): CloudKit に往復しない意味。
type ProxyMeta = {
  cls?: string | null;
  group?: string | null;
  purpose?: string | null;
  parent?: string | null;
  env?: string | null;
  // upcoming 専用(U1/U2)
  targetList?: string | null;
  repeatDays?: number | null;
  dueOffsetDays?: number | null;
  cognitiveLoad?: number | null;
};
type ProxyStore = {
  meta: Record<string, ProxyMeta>;
  notified: string[];
  acknowledged: string[];
  lastMetaReminder?: string | null;
  envKeys?: string[];
  excludedLists?: string[];
  taskPlate?: TaskPlate | null;
  taskbarPinPromptShown?: boolean;
};

type TaskPlate = {
  taskIds: string[];
  durationMinutes: number;
  environment?: string | null;
  phase: "compose" | "run";
  completedCount: number;
};

// 属性キーの既定語彙。登録済みキー(U4)があればそちらが正。
const DEFAULT_KEYS = ["家", "PC", "外出", "スーツ"];
let envKeys: string[] = [];
function keyList(): string[] {
  return envKeys.length > 0 ? envKeys : DEFAULT_KEYS;
}
// 推薦計算の内部重みのみ -- 表示しない(偽精度の禁止、Gate 2 差し戻し#2)
const SIZE_WEIGHT: Record<string, number> = { 大: 60, 中: 25, 小: 10 };
const LADDER = [
  { min: 180, label: "3時間前" },
  { min: 60, label: "1時間前" },
  { min: 10, label: "10分前" },
];

/* ---------------- tiny UI plumbing (Framework7 の代替) ---------------- */

const $ = <T extends HTMLElement = HTMLElement>(sel: string) => document.querySelector<T>(sel);

const SIDEBAR_COLLAPSED_KEY = "reminder.sidebar-collapsed";
const compactWindowQuery = window.matchMedia("(max-width: 860px)");
let userSidebarCollapsed = false;
function setSidebarCollapsed(collapsed: boolean, persist = false) {
  document.body.classList.toggle("side-collapsed", collapsed);
  const toggle = $<HTMLButtonElement>("#side-toggle");
  if (toggle) {
    toggle.setAttribute("aria-expanded", String(!collapsed));
    toggle.title = collapsed ? "サイドバーを開く" : "サイドバーを閉じる";
  }
  if (persist) {
    try {
      localStorage.setItem(SIDEBAR_COLLAPSED_KEY, String(userSidebarCollapsed));
    } catch {
      // A private/restricted WebView may not expose localStorage. The control
      // remains useful for the current window in that case.
    }
  }
}
function syncSidebarForWindow() {
  // Snapped half-screen windows always prioritise the task pane. The user's
  // preference is reapplied when the window grows back past the compact mode.
  setSidebarCollapsed(compactWindowQuery.matches || userSidebarCollapsed);
}
try {
  userSidebarCollapsed = localStorage.getItem(SIDEBAR_COLLAPSED_KEY) === "true";
} catch {
  userSidebarCollapsed = false;
}
syncSidebarForWindow();
compactWindowQuery.addEventListener("change", syncSidebarForWindow);

const overlayEl = $("#overlay");
const completionPauseEl = $("#completion-pause");
let dismissableSheet: HTMLElement | null = null;

function openSheet(id: string, dismissable: boolean) {
  const sheet = $(id);
  if (!sheet) return;
  sheet.classList.add("open");
  overlayEl?.classList.add("open");
  dismissableSheet = dismissable ? sheet : null;
}
function closeSheet(id: string) {
  $(id)?.classList.remove("open");
  if (!document.querySelector(".sheet.open")) overlayEl?.classList.remove("open");
}
overlayEl?.addEventListener("click", () => {
  if (dismissableSheet) {
    dismissableSheet.classList.remove("open");
    dismissableSheet = null;
    if (!document.querySelector(".sheet.open")) overlayEl.classList.remove("open");
  }
});

let toastTimer: number | undefined;
function toast(text: string) {
  const el = $("#toast");
  if (!el) return;
  el.textContent = text;
  el.style.display = "block";
  window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => {
    el.style.display = "none";
  }, 2200);
}

function showPreloader() {
  $("#preloader")?.classList.add("open");
}
function hidePreloader() {
  $("#preloader")?.classList.remove("open");
}
function showCompletionPause() {
  completionPauseEl?.classList.add("open");
}
function hideCompletionPause() {
  completionPauseEl?.classList.remove("open");
}
function wait(milliseconds: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, milliseconds));
}
async function withRegistrationPause<T>(fn: () => Promise<T>): Promise<T> {
  const startedAt = performance.now();
  showCompletionPause();
  try {
    return await fn();
  } finally {
    await wait(Math.max(0, 500 - (performance.now() - startedAt)));
    hideCompletionPause();
  }
}
async function withLoading<T>(fn: () => Promise<T>): Promise<T> {
  showPreloader();
  try {
    return await fn();
  } finally {
    hidePreloader();
  }
}

const statusBlock = $("#status-block");
function setStatus(html: string) {
  if (statusBlock) statusBlock.innerHTML = html;
}

function escapeHtml(s: string): string {
  const div = document.createElement("div");
  div.textContent = s;
  return div.innerHTML;
}

function friendlyError(err: unknown): string {
  const msg = String(err);
  if (msg.includes("ログインしていません")) {
    return "ログインが必要です。アプリを再起動してください。";
  }
  if (msg.includes("AUTHENTICATION_FAILED") || msg.includes("(401)") || msg.includes("(421)")) {
    return "セッションの有効期限が切れました。アプリを再起動して再ログインしてください。";
  }
  if (msg.includes("CONFLICT")) {
    return "この項目は他の場所(iPhoneなど)で更新されていました。表示を最新の状態に更新しました。";
  }
  if (msg.toLowerCase().includes("timed out") || msg.includes("request failed") || msg.toLowerCase().includes("connection")) {
    return "ネットワークに接続できませんでした。しばらくしてからもう一度お試しください。";
  }
  return msg;
}

function isConflictError(err: unknown): boolean {
  return String(err).includes("CONFLICT");
}

async function reportMutationError(err: unknown, errEl: HTMLElement | null) {
  if (errEl) errEl.textContent = friendlyError(err);
  if (isConflictError(err)) {
    await refreshCurrentView();
  }
}

const EMBLEM_GLYPHS: Array<[string, string]> = [
  ["people", "👥"],
  ["sport", "🏃"],
  ["lifestyle", "🛍️"],
  ["nature", "🌿"],
  ["food", "🍽️"],
  ["home", "🏠"],
  ["travel", "✈️"],
  ["work", "💼"],
  ["symbol", "📋"],
  ["default", "📋"],
];

function glyphForList(list: RemindersList): string {
  const emblem = list.badgeEmblem?.toLowerCase() ?? "";
  const match = EMBLEM_GLYPHS.find(([prefix]) => emblem.startsWith(prefix));
  if (match) return match[1];
  return list.title.trim().charAt(0).toUpperCase() || "?";
}

/* ---------------- state ---------------- */

let cachedLists: RemindersList[] = [];
let metaMap: Record<string, ProxyMeta> = {};
let allCache: AggregatedReminder[] = [];
let notifiedIds = new Set<string>();
let acknowledgedIds = new Set<string>();
type ArrivalDisposition = "flowed" | "plated" | "completed";
let acknowledgementQueue: AggregatedReminder[] = [];
let arrivalDispositions = new Map<string, ArrivalDisposition>();

type ViewState =
  | { kind: "dash" }
  | { kind: "acknowledgements" }
  | { kind: "list"; id: string; title: string }
  | { kind: "search"; q: string };
let currentView: ViewState = { kind: "dash" };

/// ダッシュボード集計から除外するリスト(メモ系)。アイコンクリックでトグル。
let excludedLists = new Set<string>();

type DashMode = "idle" | "compose" | "run" | "finish";
let dashMode: DashMode = "idle";
let plateIds: string[] = [];
let sessionDecl: { min: number; env: string | null } | null = null;
let runDoneCount = 0;
let editModeActive = false;
// The store is loaded before reminders, so defer matching its saved ids to
// actual cards until the first dashboard fetch completes.
let savedTaskPlate: TaskPlate | null = null;
let taskPlateRestorePending = true;

let currentReminders: AggregatedReminder[] = [];

const dashContentEl = $("#dash-content");
const listToolbarEl = $("#list-toolbar");
const rowsEl = $("#rows");
const viewErrorEl = $("#view-error");
const mainTitleEl = $("#main-title");
const listsListEl = $("#lists-list");
const listsErrorEl = $("#lists-error");
const editModeBtn = $("#edit-mode-btn");
const searchInputEl = $<HTMLInputElement>("#search-input");
const quickrowEl = $("#quickrow");

/* ---------------- derivations (写像: expression §1) ---------------- */

function metaOf(r: Reminder): ProxyMeta {
  return metaMap[r.id] ?? {};
}
function clsOf(r: Reminder): string {
  return metaOf(r).cls ?? "task";
}
/// 参照面の資格規則: 課題ありのみ。時点(signal)・習慣(habit)に加え、
/// upcoming(開始可能時間が未到達 — U1)と集計除外リスト(メモ系)も外す。
function isTaskCard(r: Reminder): boolean {
  const due = dueMs(r);
  return (
    clsOf(r) === "task" &&
    !r.completed &&
    r.listId !== upcomingListId &&
    !excludedLists.has(r.listId) &&
    // A date marks when work becomes available. Never let a future instant
    // enter the dashboard or plate just because it falls on today's date.
    (due === null || due <= Date.now())
  );
}
function sizeOf(r: Reminder): "大" | "中" | "小" | null {
  if (r.priority === 1) return "大";
  if (r.priority === 5) return "中";
  if (r.priority === 9) return "小";
  return null;
}
function sizeWeight(r: Reminder): number {
  const s = sizeOf(r);
  return s ? SIZE_WEIGHT[s] : SIZE_WEIGHT["中"];
}
function cognitiveLoadOf(r: Reminder): number | null {
  const load = metaOf(r).cognitiveLoad;
  return load === 1 || load === 2 || load === 3 ? load : null;
}
function cognitiveLoadLabel(r: Reminder): string {
  const labels: Record<number, string> = { 1: "思考: 軽", 2: "思考: 中", 3: "思考: 重" };
  const load = cognitiveLoadOf(r);
  return load ? labels[load] : "";
}
function cognitiveLoadBadge(r: Reminder): string {
  const label = cognitiveLoadLabel(r);
  return label ? `<span class="qbadge purple">${label}</span>` : "";
}
function averageCognitiveLoad(ids: string[]): number | null {
  const loads = ids
    .map(byId)
    .filter((r): r is AggregatedReminder => !!r)
    .map(cognitiveLoadOf)
    .filter((load): load is number => load !== null);
  return loads.length > 0 ? loads.reduce((sum, load) => sum + load, 0) / loads.length : null;
}
function dueMs(r: Reminder): number | null {
  return r.dueDate ? new Date(r.dueDate).getTime() : null;
}
function endOfToday(): Date {
  const d = new Date();
  d.setHours(23, 59, 59, 999);
  return d;
}
function isOverdue(r: Reminder): boolean {
  const m = dueMs(r);
  return m !== null && m < Date.now();
}
function isDueToday(r: Reminder): boolean {
  const m = dueMs(r);
  return m !== null && m <= Date.now() && !isOverdue(r) && m <= endOfToday().getTime();
}
function slackDays(r: Reminder): number {
  const m = dueMs(r);
  return m === null ? Infinity : Math.max(0, (m - Date.now()) / 86400000);
}
function ageDays(r: Reminder): number {
  if (!r.created) return 0;
  return Math.max(0, (Date.now() - new Date(r.created).getTime()) / 86400000);
}
function fmtDue(r: Reminder): string {
  if (!r.dueDate) return "締切不明";
  const d = new Date(r.dueDate);
  const sameDay = d.toDateString() === new Date().toDateString();
  const dd = `${d.getMonth() + 1}/${d.getDate()}`;
  const hm = `${d.getHours()}:${String(d.getMinutes()).padStart(2, "0")}`;
  // 終日=締切(鳴らない)/時刻つき=発火(鳴る)
  if (r.allDay) return `締切 ${sameDay ? "今日" : dd}`;
  return `🔔 ${sameDay ? hm : `${dd} ${hm}`}`;
}
function byId(id: string): AggregatedReminder | undefined {
  return allCache.find((r) => r.id === id);
}

/* メタタグ(U3/U4): 属性はタイトル内の [キー] として持つ。
   iOS からも見え、ローカルストアが消えても属性は生き残る。 */
function parseTags(title: string): { tags: string[]; clean: string } {
  const tags: string[] = [];
  const clean = title
    // `||spoiler||` is deliberately kept in the iCloud-visible title, so the
    // choice survives a proxy-store reset and is understandable on other apps.
    .replace(/\|\|\s*spoiler\s*\|\|/gi, "")
    .replace(/\[([^\[\]]+)\]/g, (_m, k: string) => {
      const key = k.trim();
      if (key && key.toLowerCase() !== "spoiler" && !tags.includes(key)) tags.push(key);
      return "";
    })
    .replace(/\s+/g, " ")
    .trim();
  return { tags, clean };
}
function isSpoilerTask(r: Reminder): boolean {
  return /\|\|\s*spoiler\s*\|\||\[spoiler\]/i.test(r.title);
}
function spoilerTitle(title: string, enabled: boolean): string {
  const withoutSpoiler = title
    .replace(/\|\|\s*spoiler\s*\|\|\s*/gi, "")
    .replace(/\[spoiler\]\s*/gi, "")
    .trim();
  return enabled ? `||spoiler||${withoutSpoiler ? ` ${withoutSpoiler}` : ""}` : withoutSpoiler;
}
function titleHtml(r: Reminder, revealSpoilers = false): string {
  if (isSpoilerTask(r) && !revealSpoilers) return "🎲 非表示タスク";
  // The active task is the deliberate reveal boundary: preview surfaces and
  // the draft plate conceal spoilers until the task reaches the spotlight.
  return cleanTitle(r)
    .split(/(\|\|[^|\r\n]+\|\|)/g)
    .map((part) => {
      const match = part.match(/^\|\|([^|\r\n]+)\|\|$/);
      if (!match) return escapeHtml(part);
      return revealSpoilers
        ? escapeHtml(match[1])
        : `<span class="inline-spoiler" aria-label="非表示のテキスト">${escapeHtml(match[1])}</span>`;
    })
    .join("");
}
function tagsOf(r: Reminder): string[] {
  return parseTags(r.title).tags;
}
function cleanTitle(r: Reminder): string {
  const c = parseTags(r.title).clean;
  return c || r.title;
}
function tagBadges(r: Reminder): string {
  return tagsOf(r)
    .map((t) => `<span class="qbadge purple">${escapeHtml(t)}</span>`)
    .join("");
}

/* ---------------- data loading ---------------- */

// Creation is deliberately routed to these three user-owned collections. The
// quick-add forms never ask for a collection: one-time work goes to 課題,
// routines go to 習慣, and work that is not available yet waits in upcoming.
let upcomingListId: string | null = null;
let taskListId: string | null = null;
let routineListId: string | null = null;
// Fetching every collection at once can overwhelm both CloudKit and the
// WebView on accounts with many lists. Keep the UI responsive without
// changing the data returned or the order in which it is rendered.
const MAX_CONCURRENT_LIST_FETCHES = 4;

async function loadLists(): Promise<void> {
  cachedLists = await invoke<RemindersList[]>("list_lists");
  upcomingListId = cachedLists.find((l) => l.title.trim().toLowerCase() === "upcoming")?.id ?? null;
  taskListId = cachedLists.find((l) => l.title.trim() === "課題")?.id ?? null;
  routineListId = cachedLists.find((l) => l.title.trim() === "習慣")?.id ?? null;
  const laterBtn = $("#quick-later-btn");
  if (laterBtn) laterBtn.style.display = upcomingListId && routineListId ? "" : "none";
  renderListsNav();
}

function requireCollection(id: string | null, title: string): string | null {
  if (id) return id;
  toast(`iOS Reminders で「${title}」リストを作成してからもう一度お試しください`);
  return null;
}

async function loadProxyStore(): Promise<void> {
  const store = await invoke<ProxyStore>("get_proxy_store");
  metaMap = store.meta ?? {};
  notifiedIds = new Set(store.notified ?? []);
  acknowledgedIds = new Set(store.acknowledged ?? []);
  envKeys = store.envKeys ?? [];
  excludedLists = new Set(store.excludedLists ?? []);
  if (taskPlateRestorePending) savedTaskPlate = store.taskPlate ?? null;
  // 初回だけ既定語彙をストアへ書き込み、以後はストア(proxy_store.json)が
  // 唯一の正になる — ハードコードの解消。ファイルの手編集も有効。
  if (envKeys.length === 0) {
    envKeys = [...DEFAULT_KEYS];
    void invoke("set_env_keys", { keys: envKeys });
  }
}

function persistTaskPlate() {
  const taskPlate: TaskPlate | null =
    (dashMode === "compose" || dashMode === "run") && sessionDecl && plateIds.length > 0
      ? {
          taskIds: [...plateIds],
          durationMinutes: sessionDecl.min,
          environment: sessionDecl.env,
          phase: dashMode,
          completedCount: runDoneCount,
        }
      : null;
  const save = taskPlate
    ? invoke("set_task_plate", { taskPlate })
    : invoke("clear_task_plate");
  void save.catch((err) => console.warn("could not persist Task Plate", err));
}

function restoreTaskPlate() {
  if (!taskPlateRestorePending) return;
  taskPlateRestorePending = false;
  const saved = savedTaskPlate;
  savedTaskPlate = null;
  if (!saved) return;
  if (saved.phase !== "compose" && saved.phase !== "run") {
    persistTaskPlate();
    return;
  }

  const ids = [...new Set(saved.taskIds)].filter((id) => {
    const reminder = byId(id);
    return reminder !== undefined && isTaskCard(reminder);
  });
  const duration = Number.isInteger(saved.durationMinutes)
    ? Math.min(24 * 60, Math.max(1, saved.durationMinutes))
    : 60;
  if (ids.length === 0) {
    persistTaskPlate();
    return;
  }

  plateIds = ids;
  sessionDecl = { min: duration, env: saved.environment ?? null };
  runDoneCount = Number.isInteger(saved.completedCount) ? Math.max(0, saved.completedCount) : 0;
  dashMode = saved.phase;
  // Re-save after discarding reminders completed/deleted elsewhere while the
  // app was closed, so future launches do not repeatedly attempt to restore them.
  if (ids.length !== saved.taskIds.length || duration !== saved.durationMinutes) persistTaskPlate();
  toast("前回のタスク皿を復元しました。");
}

function promptToPinTaskbarOnce(store: ProxyStore) {
  if (store.taskbarPinPromptShown || !navigator.userAgent.includes("Windows")) return;
  // An unpackaged Windows desktop app cannot pin itself; remember that the
  // explanation was shown and give the user the native Windows steps once.
  void invoke("mark_taskbar_pin_prompt_shown").catch((err) =>
    console.warn("could not record taskbar pin prompt", err),
  );
  window.setTimeout(() => {
    window.alert("通知を見逃さないよう、タスクバーの reminder アイコンを右クリックして「タスクバーにピン留めする」を選んでください。");
  }, 0);
}

async function fetchAll(): Promise<AggregatedReminder[]> {
  const perList: AggregatedReminder[][] = [];
  for (let start = 0; start < cachedLists.length; start += MAX_CONCURRENT_LIST_FETCHES) {
    const batch = cachedLists.slice(start, start + MAX_CONCURRENT_LIST_FETCHES);
    perList.push(
      ...(await Promise.all(
        batch.map(async (list) => {
          const items = await invoke<Reminder[]>("list_reminders", {
            listId: list.id,
            includeCompleted: false,
          });
          return items.map((r) => ({ ...r, listTitle: list.title }));
        }),
      )),
    );
  }
  allCache = perList.flat();
  return allCache;
}

function renderListsNav() {
  if (!listsListEl) return;
  listsListEl.innerHTML = cachedLists
    .map((l) => {
      const on = currentView.kind === "list" && currentView.id === l.id;
      const excluded = excludedLists.has(l.id);
      const color = l.colorHex ?? "#8E8E93";
      return `
      <button class="nav list-item ${on ? "on" : ""} ${excluded ? "excluded" : ""}"
        data-list-id="${escapeHtml(l.id)}">
        <span class="list-badge" style="background-color: ${escapeHtml(color)}"
          data-exclude-id="${escapeHtml(l.id)}"
          title="${excluded ? "集計対象外(クリックで戻す)" : "クリックで集計対象から外す(メモ系リスト用)"}">${glyphForList(l)}</span>
        ${escapeHtml(l.title)}
        <span class="count">${excluded ? "🚫" : l.reminderIds.length}</span>
      </button>`;
    })
    .join("");
  $("#dashboard-nav-item")?.classList.toggle("on", currentView.kind === "dash");
  refreshAcknowledgementNav();
}

function refreshAcknowledgementNav() {
  const arrivals = acknowledgementCandidates();
  const acknowledgementNav = $("#acknowledgements-nav-item");
  if (acknowledgementNav) {
    acknowledgementNav.style.display = arrivals.length > 0 ? "" : "none";
    acknowledgementNav.classList.toggle("on", currentView.kind === "acknowledgements");
  }
  const acknowledgementCount = $("#acknowledgements-count");
  if (acknowledgementCount) acknowledgementCount.textContent = String(arrivals.length);
}

/* ---------------- container switching + skeleton ---------------- */

function showContainers(which: "dash" | "rows" | "rows-with-toolbar") {
  if (dashContentEl) dashContentEl.style.display = which === "dash" ? "" : "none";
  if (rowsEl) rowsEl.style.display = which === "dash" ? "none" : "";
  if (listToolbarEl) listToolbarEl.style.display = which === "rows-with-toolbar" ? "" : "none";
}

function skeletonHtml(): string {
  return `
    <div class="skel" style="width:38%"></div>
    <div class="skel"></div>
    <div class="skel" style="width:72%"></div>`;
}

/* ---------------- 締切支配ゾーン + 編成エンジン ---------------- */

function deadlineZone(all: AggregatedReminder[]) {
  const seen = new Set<string>();
  const pick = (arr: AggregatedReminder[]) =>
    arr.filter((r) => !seen.has(r.id)).map((r) => (seen.add(r.id), r));
  const tasks = all.filter(isTaskCard);
  const byDueAsc = (a: Reminder, b: Reminder) => (dueMs(a) ?? 0) - (dueMs(b) ?? 0);
  const od = pick(tasks.filter(isOverdue).sort(byDueAsc));
  const wip = pick(tasks.filter((r) => r.flagged));
  const td = pick(tasks.filter(isDueToday).sort(byDueAsc));
  return { od, wip, td, all: [...od, ...wip, ...td] };
}

type Candidate = { r: AggregatedReminder; score: number; why: Array<[string, string]> };

function candidatesFor(env: string | null, plate: string[]): Candidate[] {
  const inPlate = new Set(plate);
  const zone = new Set(deadlineZone(allCache).all.map((r) => r.id));
  const targetCognitiveLoad = averageCognitiveLoad(plate) ?? 2;
  const platePurposes = new Set(
    plate.map((id) => metaMap[id]?.purpose).filter((p): p is string => !!p),
  );
  return allCache
    .filter((r) => isTaskCard(r) && !inPlate.has(r.id) && !zone.has(r.id))
    .map((r) => {
      let score = 0;
      const why: Array<[string, string]> = [];
      if (slackDays(r) <= 2) {
        score += 100;
        why.push(["⏳逼迫", "red"]);
      }
      if (env && tagsOf(r).includes(env)) {
        score += 30;
        why.push(["👔同環境", "purple"]);
      }
      const p = metaOf(r).purpose;
      const cognitiveLoad = cognitiveLoadOf(r);
      if (cognitiveLoad !== null) {
        // Favor a sustainable middle effort initially, then keep subsequent
        // additions close to the average effort already on the plate.
        const difference = Math.abs(cognitiveLoad - targetCognitiveLoad);
        score += Math.round((1 - difference / 2) * 35);
        why.push([cognitiveLoadLabel(r), "purple"]);
      }
      if (p && platePurposes.has(p)) {
        score += 20;
        why.push(["🔗同系統", "blue"]);
      }
      if (!r.dueDate) {
        score += 25;
        why.push(["🌱いつでも", "green"]);
        const a = ageDays(r);
        if (a >= 7) {
          score += Math.min(a, 30);
          why.push([`⬆浮上(${Math.floor(a)}日)`, "orange"]);
        }
      }
      if (isSpoilerTask(r)) why.push(["🎲 非表示", "purple"]);
      if (why.length === 0) why.push(["・柔軟", ""]);
      return { r, score, why };
    })
    .sort((a, b) => b.score - a.score);
}

function plateWeight(): number {
  return plateIds.reduce((acc, id) => {
    const r = byId(id);
    return acc + (r ? sizeWeight(r) : 0);
  }, 0);
}

/// 皿の自動仮組み: 義務全部 + 締切不明を必ず1枚 + 高スコア順に容量まで。
/// Spoiler cards are intentionally not ordinary recommendations.  They are
/// dealt into the plate at intervals, where selecting the plate reveals them,
/// instead of repeatedly tempting the user from the candidate column.
function autoComposePlate() {
  if (!sessionDecl) return;
  const decl = sessionDecl;
  plateIds = deadlineZone(allCache).all.map((r) => r.id);
  const room = () => decl.min - plateWeight();
  const regularCandidates = () => candidatesFor(decl.env, plateIds).filter((c) => !isSpoilerTask(c.r));
  const noDeadline = regularCandidates().find(
    (c) => !c.r.dueDate && sizeWeight(c.r) <= room(),
  );
  if (noDeadline) plateIds.push(noDeadline.r.id);
  for (const c of regularCandidates()) {
    if (plateIds.length >= 8) break;
    if (sizeWeight(c.r) <= room()) plateIds.push(c.r.id);
  }

  // Deal an eligible hidden task after every three visible tasks (and one in
  // a short plate when room permits). This is deterministic, respects the
  // declared time budget, and never displaces a deadline-zone obligation.
  const spoilers = candidatesFor(decl.env, plateIds).filter((c) => isSpoilerTask(c.r));
  let insertAt = Math.min(3, plateIds.length);
  for (const spoiler of spoilers) {
    if (plateIds.length >= 8 || sizeWeight(spoiler.r) > room()) continue;
    plateIds.splice(insertAt, 0, spoiler.r.id);
    insertAt = Math.min(insertAt + 4, plateIds.length);
  }
}

/* ---------------- shared row rendering ---------------- */

function whyBadges(why: Array<[string, string]>): string {
  return why.map(([w, c]) => `<span class="qbadge ${c}">${w}</span>`).join("");
}
function sizeBadge(r: Reminder): string {
  const s = sizeOf(r);
  return s ? `<span class="qbadge">${s}</span>` : "";
}

function rowHtml(
  r: AggregatedReminder,
  opts: { showList?: boolean; draggable?: boolean; revealSpoiler?: boolean } = {},
): string {
  const cls = clsOf(r);
  const hidden = isSpoilerTask(r) && !opts.revealSpoiler;
  const clsBadge =
    cls === "signal"
      ? `<span class="qbadge orange">時点</span>`
      : cls === "habit"
        ? `<span class="qbadge green">習慣</span>`
        : "";
  const groupBadge = metaOf(r).group ? `<span class="qbadge purple">イベント</span>` : "";
  const dueBadge = isOverdue(r) && cls === "task"
    ? `<span class="qbadge red">⚠期限切れ</span>`
    : isDueToday(r) && cls === "task"
      ? `<span class="qbadge blue">今日</span>`
      : "";
  const metaBits = hidden
    ? ["皿に載るまで内容は非表示です"]
    : [
    fmtDue(r),
    opts.showList ? r.listTitle : null,
    metaOf(r).purpose ? `目的: ${metaOf(r).purpose}` : null,
  ]
    .filter((x): x is string => !!x)
    .map(escapeHtml)
    .join(" ・ ");
  return `
    <div class="row ${cls !== "task" ? "row-ghost" : ""} ${hidden ? "row-spoiler" : ""}" data-reminder-id="${escapeHtml(r.id)}"
      ${opts.draggable ? 'draggable="true"' : ""}>
      <input type="checkbox" class="chk" data-reminder-id="${escapeHtml(r.id)}" ${r.completed ? "checked" : ""} />
      <button class="flagbtn ${r.flagged ? "on" : ""}" data-reminder-id="${escapeHtml(r.id)}"
        title="${r.flagged ? "着手中(タップで解除)" : "タップで着手中にする"}">🚩</button>
      <div class="t" data-edit-id="${escapeHtml(r.id)}">
        <div class="name">${titleHtml(r, opts.revealSpoiler)} ${hidden ? "" : `${dueBadge}${clsBadge}${groupBadge}${sizeBadge(r)}${tagBadges(r)}`}</div>
        <div class="meta">${metaBits}${!hidden && r.desc ? ` ・ ${escapeHtml(r.desc)}` : ""}</div>
      </div>
    </div>`;
}

function renderRows(rows: AggregatedReminder[], showList: boolean, emptyMessage = "リマインダーはありません。") {
  if (!rowsEl) return;
  currentReminders = rows;
  rowsEl.innerHTML =
    rows.length === 0
      ? `<div class="empty">${escapeHtml(emptyMessage)}</div>`
      : `<div class="cardbox">${rows.map((r) => rowHtml(r, { showList, draggable: editModeActive })).join("")}</div>`;
}

/* ---------------- dashboard rendering ---------------- */

function renderDash() {
  if (!dashContentEl) return;
  showContainers("dash");
  if (mainTitleEl) mainTitleEl.textContent = "ダッシュボード";
  if (dashMode === "idle") renderIdle();
  else if (dashMode === "compose") renderCompose();
  else if (dashMode === "run") renderRun();
  else renderFinish();
}

function renderIdle() {
  if (!dashContentEl) return;
  const zone = deadlineZone(allCache);
  const tasks = allCache.filter(isTaskCard);
  const balUnknown = tasks.filter((r) => !r.dueDate).length;
  const balWeek = tasks.filter((r) => r.dueDate && !isOverdue(r) && slackDays(r) < 7).length;
  const next = zone.all[0];

  let html = `
    <div id="balance">
      <span><b>${balUnknown}</b>件 締切不明</span>
      <span><b>${balWeek}</b>件 今週締切</span>
    </div>`;

  if (next) {
    const why = isOverdue(next)
      ? "⚠ 期限切れ — 最優先です"
      : next.flagged
        ? "🚩 着手中 — まず完遂しましょう"
        : "📅 今日が期限です";
    const nextDetails = isSpoilerTask(next)
      ? "皿に載せるまで内容は非表示です"
      : `${why} ・ ${fmtDue(next)}${sizeOf(next) ? ` ・ ${sizeOf(next)}` : ""} ・ ${escapeHtml(next.listTitle)}${tagsOf(next).length ? ` ・ ${tagsOf(next).map(escapeHtml).join(" ")}` : ""}`;
    html += `
      <div id="nexthand">
        <div class="lbl">次の一手</div>
        <div class="name">${titleHtml(next)}</div>
        <div class="why">${nextDetails}</div>
        <div class="acts">
          <button data-action="do-next" data-id="${escapeHtml(next.id)}">これをやる</button>
          <button data-action="done" data-id="${escapeHtml(next.id)}">完了にする</button>
        </div>
      </div>`;
    const rest = zone.all.slice(1);
    const undated = tasks.filter((r) => !r.dueDate && r.id !== next.id);
    const continuation = [...rest, ...undated.filter((r) => !rest.some((x) => x.id === r.id))];
    if (continuation.length > 0) {
      // 規律: 続きが想定以上でもここでだけスクロール(max-height は CSS)
      html += `
        <div class="cardbox">
          <div class="muted" style="margin-bottom:4px">締切支配ゾーンの続き(義務・少数)</div>
          <div class="zone-rest">${continuation.map((r) => rowHtml(r, { showList: true })).join("")}</div>
        </div>`;
    }
  } else {
    const undated = tasks.filter((r) => !r.dueDate);
    if (undated.length > 0) {
      html += `<div class="cardbox"><div class="muted" style="margin-bottom:4px">締切支配ゾーンの続き(義務・少数)</div><div class="zone-rest">${undated.map((r) => rowHtml(r, { showList: true })).join("")}</div></div>`;
    } else {
      html += `<div class="cardbox empty">義務(期限切れ・今日)はありません 🎉<br/>時間があるなら、下で宣言して皿を組みましょう。</div>`;
    }
  }

  html += `
    <div class="cardbox">
      <div class="muted" style="margin-bottom:8px">セッション宣言 — この時間で何を組む?</div>
      <div class="declare">
        今から
        <select id="d-min">
          <option value="30">30分</option>
          <option value="60" selected>1時間</option>
          <option value="120">2時間</option>
          <option value="180">3時間</option>
        </select>
        <select id="d-env">
          <option value="">環境指定なし</option>
          ${keyList()
            .map((e) => `<option>${escapeHtml(e)}</option>`)
            .join("")}
        </select>
        <button class="primary" data-action="declare">皿を組む</button>
      </div>
    </div>`;
  dashContentEl.innerHTML = html;
}

function renderCompose() {
  if (!dashContentEl || !sessionDecl) return;
  const cands = candidatesFor(sessionDecl.env, plateIds);
  const used = plateWeight();
  const cap = sessionDecl.min;
  const pct = Math.min(100, Math.round((used / cap) * 100));
  const capNote =
    used > cap
      ? "溢れ気味 — 減らすか時間を伸ばしてください"
      : used / cap < 0.7
        ? "まだゆとりがあります"
        : "ちょうど良い量です";

  const plateItems = plateIds.map((id) => byId(id)).filter((r): r is AggregatedReminder => !!r);

  const plateHtml = plateItems
    .map((r, i) => {
      let breather = "";
      const prev = plateItems[i - 1];
      const nextItem = plateItems[i + 1];
      if (i >= 1 && sizeOf(r) !== "小" && prev && sizeOf(prev) !== "小" && nextItem && sizeOf(nextItem) !== "小") {
        const small = cands.find((c) => sizeOf(c.r) === "小" && !isSpoilerTask(c.r));
        if (small) {
          breather = `
            <div class="breather">☕ ここで息抜きを挟みませんか —
              <button data-action="insert-breather" data-id="${escapeHtml(small.r.id)}" data-i="${i + 1}">
                ${titleHtml(small.r)}(小)を挿入</button>
            </div>`;
        }
      }
      return `
        <div class="plate-item" draggable="true" data-plate-i="${i}">
          <div class="t">
            <div class="name">${titleHtml(r)} ${sizeBadge(r)}${cognitiveLoadBadge(r)}${tagBadges(r)}</div>
            <div class="meta">${fmtDue(r)}</div>
          </div>
          <button data-action="remove-plate" data-i="${i}">✕</button>
        </div>${breather}`;
    })
    .join("");

  dashContentEl.innerHTML = `
    <div class="cardbox muted">
      宣言: 今から ${cap}分${sessionDecl.env ? ` ・ 環境=${escapeHtml(sessionDecl.env)}` : ""}
      — 皿は自動で仮組み済み(締切不明を必ず1枚混ぜ、非表示タスクは定期的に挿入します)。入れ替え・削除は自由。
    </div>
    <div class="compose">
      <div class="col cardbox">
        <div class="compose-head">候補(理由つき)</div>
        <div class="cand-list">
        ${
          cands.length > 0
            ? cands
                .map(
                  (c) => `
          <div class="cand ${isSpoilerTask(c.r) ? "cand-spoiler" : ""}" draggable="true" data-drag-id="${escapeHtml(c.r.id)}">
            <div class="t">
              <div class="name">${titleHtml(c.r)} ${isSpoilerTask(c.r) ? "" : `${sizeBadge(c.r)}${cognitiveLoadBadge(c.r)}${tagBadges(c.r)}`}</div>
              <div class="meta">${isSpoilerTask(c.r) ? "皿へ載せると内容を公開" : fmtDue(c.r)} ${whyBadges(c.why)}</div>
            </div>
            <button data-action="add-plate" data-id="${escapeHtml(c.r.id)}">＋皿へ</button>
          </div>`,
                )
                .join("")
            : `<div class="empty">候補はもうありません</div>`
        }
        </div>
      </div>
      <div class="col cardbox" id="plate-drop">
        <div class="compose-head">皿(このセッションの献立)</div>
        <div class="capwrap"><div class="capbar ${used > cap ? "over" : ""}" style="width:${pct}%"></div></div>
        <div class="muted">${capNote}</div>
        <div class="plate-list" style="margin-top:8px">${plateHtml || `<div class="empty">皿は空です。候補から選んでください。</div>`}</div>
        <div class="compose-actions">
          <button class="primary" data-action="start-run" ${plateIds.length ? "" : "disabled"}>この皿で開始</button>
          <button class="ghostbtn" data-action="cancel-compose">やめる</button>
        </div>
      </div>
    </div>`;
}

function arrivingTasks(): AggregatedReminder[] {
  return allCache
    .filter((r) => isTaskCard(r) && notifiedIds.has(r.id) && !acknowledgedIds.has(r.id))
    .sort((a, b) => (dueMs(a) ?? 0) - (dueMs(b) ?? 0))
}

function acknowledgementCandidates(): AggregatedReminder[] {
  // This is an arrival inbox, not a general task inbox. A task that is
  // immediately available belongs on the dashboard until it actually rings.
  return arrivingTasks();
}

function acknowledgementFooter(r: Reminder): { text: string; old: boolean } {
  const now = Date.now();
  const timestamp = dueMs(r) ?? new Date(r.created ?? now).getTime();
  const elapsed = Math.max(0, now - timestamp);
  const day = 24 * 60 * 60 * 1000;
  if (dueMs(r) !== null && elapsed < day) {
    const minutes = Math.floor(elapsed / 60000);
    if (minutes === 0) return { text: "ついさっき", old: false };
    if (minutes < 60) return { text: `${minutes}分前`, old: false };
    return { text: `${Math.floor(minutes / 60)}時間前`, old: false };
  }
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const target = new Date(timestamp);
  target.setHours(0, 0, 0, 0);
  const days = Math.max(0, Math.round((today.getTime() - target.getTime()) / day));
  return { text: days === 0 ? "今日" : days === 1 ? "昨日" : `${days}日前`, old: elapsed >= day };
}

function plateCapacitySummary(): string {
  if (!sessionDecl || (dashMode !== "compose" && dashMode !== "run")) return "皿は開始されていません";
  const ratio = plateWeight() / sessionDecl.min;
  const room = ratio < 0.45 ? "余裕があります" : ratio < 0.8 ? "少し余裕があります" : ratio <= 1 ? "ほぼ一杯です" : "容量を超えています";
  return `いまの皿: ${room}`;
}

function canAddToPlate(): boolean {
  // The acknowledgement inbox can start a plate with its first task.
  return true;
}

function renderAcknowledgements() {
  showContainers("dash");
  if (mainTitleEl) mainTitleEl.textContent = "受け取り確認";
  renderListsNav();
  const queue = [...acknowledgementQueue].sort(
    (a, b) => {
      const resolvedOrder = Number(arrivalDispositions.has(a.id)) - Number(arrivalDispositions.has(b.id));
      if (resolvedOrder !== 0) return resolvedOrder;
      return (dueMs(a) ?? new Date(a.created ?? 0).getTime()) - (dueMs(b) ?? new Date(b.created ?? 0).getTime());
    },
  );
  const pending = queue.filter((r) => !arrivalDispositions.has(r.id));
  const items = queue.length
    ? queue
        .map(
          (r) => {
            const disposition = arrivalDispositions.get(r.id);
            const status = disposition === "flowed" ? "流しました" : disposition === "plated" ? "皿の先頭に乗せました" : disposition === "completed" ? "完了済み" : "";
            const footer = acknowledgementFooter(r);
            return `<div class="ack-item cardbox ${disposition ? "resolved" : ""}" data-ack-card-id="${escapeHtml(r.id)}">
            <div class="t"><div class="name">${titleHtml(r)} ${isSpoilerTask(r) ? "" : sizeBadge(r)}</div><div class="ack-footer ${footer.old ? "too-old" : ""}">${footer.text}</div></div>
            ${disposition ? `<div class="ack-status">${status}</div>` : `<div class="ack-actions">
              <button class="ghostbtn" data-action="flow-arrival" data-id="${escapeHtml(r.id)}">流す</button>
              <button class="primary" data-action="plate-arrival" data-id="${escapeHtml(r.id)}" ${canAddToPlate() ? "" : "disabled"}>皿に乗せる</button>
              <button class="donebtn" data-action="complete-arrival" data-id="${escapeHtml(r.id)}">完了済み</button>
            </div>`}
          </div>`;
          },
        )
        .join("")
    : `<div class="empty">確認が必要なタスクはありません。</div>`;
  if (dashContentEl) dashContentEl.innerHTML = `<div id="acknowledgements" class="ack-screen">
    <div class="ack-heading"><h2>受け取り確認</h2><p class="muted" id="acknowledgements-pending">${pending.length > 0 ? `あと ${pending.length} 件です。ひとつずつ判断できます。` : "すべて整理できました。"}</p></div>
    <div class="ack-plate-summary">${escapeHtml(plateCapacitySummary())}</div>
    <div class="ack-list">${items}</div>
    ${queue.length > 0 && pending.length === 0 ? `<div class="ack-finish"><button class="primary" data-action="ack-dashboard" autofocus>ダッシュボードへ戻る</button></div>` : ""}
  </div>`;
  if (queue.length > 0 && pending.length === 0) requestAnimationFrame(() => $("[data-action='ack-dashboard']")?.focus());
}

function renderAfterAcknowledgementTransition() {
  if (currentView.kind === "acknowledgements") renderAcknowledgements();
  else {
    refreshAcknowledgementNav();
    if (currentView.kind === "dash") renderDash();
  }
}

function transitionAcknowledgement(id: string, disposition: ArrivalDisposition): () => void {
  const wasAcknowledged = acknowledgedIds.has(id);
  const previousDisposition = arrivalDispositions.get(id);
  acknowledgedIds.add(id);
  arrivalDispositions.set(id, disposition);
  renderAfterAcknowledgementTransition();
  return () => {
    if (!wasAcknowledged) acknowledgedIds.delete(id);
    if (previousDisposition) arrivalDispositions.set(id, previousDisposition);
    else arrivalDispositions.delete(id);
    renderAfterAcknowledgementTransition();
  };
}

function renderRun() {
  if (!dashContentEl) return;
  plateIds = plateIds.filter((id) => {
    const r = byId(id);
    return !!r && !r.completed;
  });
  const current = plateIds.length > 0 ? byId(plateIds[0]) : undefined;
  if (!current) {
    dashMode = "finish";
    persistTaskPlate();
    renderFinish();
    return;
  }
  const restHtml = plateIds
    .map((id, i) => {
      const r = byId(id);
      if (!r) return "";
      return `<div class="run-line ${i === 0 ? "now" : ""}">${i === 0 ? "▶ " : ""}${titleHtml(r, i === 0)} ${sizeBadge(r)}</div>`;
    })
    .join("");
  dashContentEl.innerHTML = `
    <div id="runcard">
      <div class="muted">いまこれ(🚩 着手中は自動で点きます)</div>
      <div class="name">🚩 ${titleHtml(current, true)}</div>
      <div class="muted">${fmtDue(current)}${sizeOf(current) ? ` ・ ${sizeOf(current)}` : ""} ・ ${escapeHtml(current.listTitle)}${tagsOf(current).length ? ` ・ ${tagsOf(current).map(escapeHtml).join(" ")}` : ""}</div>
      <div class="acts">
        <button class="primary" data-action="run-done">完了</button>
        <button class="ghostbtn" data-action="run-skip">スキップ(合わない)</button>
        <button class="ghostbtn" data-action="run-stop">中断して待機へ</button>
      </div>
    </div>
    <div class="cardbox">
      <div class="muted" style="margin-bottom:4px">皿の進行(完了 ${runDoneCount} / 残り ${plateIds.length})</div>
      <div class="run-lines">${restHtml}</div>
    </div>`;
}

function renderFinish() {
  if (!dashContentEl) return;
  dashContentEl.innerHTML = `
    <div class="cardbox finish">
      <div class="big">🎉</div>
      <h2>皿を完走しました</h2>
      <div class="muted">今日はもう終わっていい? それとももう一皿?</div>
      <div class="acts">
        <button class="ghostbtn" data-action="finish-done">おしまい</button>
        <button class="primary" data-action="finish-again">もう一皿</button>
      </div>
    </div>`;
}

/* ---------------- dashboard actions ---------------- */

async function ensureFlagged(r: AggregatedReminder, flagged: boolean) {
  if (r.flagged === flagged) return;
  try {
    const updated = await invoke<Reminder>("update_reminder", { reminder: { ...r, flagged } });
    Object.assign(r, updated);
  } catch (err) {
    console.warn("flag update failed", err);
  }
}

async function completeReminder(id: string) {
  const r = byId(id);
  if (!r) return;
  try {
    const patch = r.flagged ? { completed: true, flagged: false } : { completed: true };
    await withLoading(() => invoke<Reminder>("update_reminder", { reminder: { ...r, ...patch } }));
    allCache = allCache.filter((x) => x.id !== id);
    plateIds = plateIds.filter((x) => x !== id);
    persistTaskPlate();
    promptNextTask(r);
  } catch (err) {
    await reportMutationError(err, viewErrorEl);
  }
}

function acknowledgeReminder(id: string) {
  const rollback = transitionAcknowledgement(id, "flowed");
  void invoke("acknowledge_reminder", { id }).catch(async (err) => {
    rollback();
    await reportMutationError(err, viewErrorEl);
  });
}

function plateArrival(id: string) {
  const reminder = byId(id);
  if (!reminder) return;
  const prior = {
    plateIds: [...plateIds],
    sessionDecl: sessionDecl ? { ...sessionDecl } : null,
    dashMode,
    runDoneCount,
  };
  const startsPlate = !sessionDecl || (dashMode !== "compose" && dashMode !== "run");
  if (startsPlate) {
    // Match the dashboard's default declaration without making the user leave
    // the arrival decision just to create an empty plate first.
    sessionDecl = { min: 60, env: null };
    dashMode = "compose";
    runDoneCount = 0;
    plateIds = [];
  }
  if (!plateIds.includes(id)) plateIds.unshift(id);
  persistTaskPlate();
  const rollback = transitionAcknowledgement(id, "plated");
  if (startsPlate) toast("新しい皿を始めました");
  void invoke("acknowledge_reminder", { id }).then(() => {
    if (dashMode === "run") void ensureFlagged(reminder, true);
  }).catch(async (err) => {
    plateIds = prior.plateIds;
    sessionDecl = prior.sessionDecl;
    dashMode = prior.dashMode;
    runDoneCount = prior.runDoneCount;
    persistTaskPlate();
    rollback();
    await reportMutationError(err, viewErrorEl);
  });
}

function completeArrival(id: string) {
  const reminder = byId(id);
  if (!reminder) return;
  const priorCache = allCache;
  const priorPlateIds = [...plateIds];
  allCache = allCache.filter((r) => r.id !== id);
  plateIds = plateIds.filter((plateId) => plateId !== id);
  persistTaskPlate();
  const rollback = transitionAcknowledgement(id, "completed");
  const patch = reminder.flagged ? { completed: true, flagged: false } : { completed: true };
  // Completion should feel acknowledged before the normal follow-up prompt
  // arrives, without making the user wait for the remote save.
  let completionAccepted = true;
  showCompletionPause();
  window.setTimeout(() => {
    hideCompletionPause();
    if (completionAccepted) promptNextTask(reminder);
  }, 500);
  void invoke<Reminder>("update_reminder", { reminder: { ...reminder, ...patch } }).catch(async (err) => {
    completionAccepted = false;
    allCache = priorCache;
    plateIds = priorPlateIds;
    persistTaskPlate();
    rollback();
    closeQuick();
    await reportMutationError(err, viewErrorEl);
  });
}

async function toggleFlagById(id: string) {
  const r = byId(id) ?? currentReminders.find((x) => x.id === id);
  if (!r) return;
  try {
    const updated = await invoke<Reminder>("update_reminder", { reminder: { ...r, flagged: !r.flagged } });
    Object.assign(r, updated);
    rerenderCurrentView();
  } catch (err) {
    await reportMutationError(err, viewErrorEl);
  }
}

function rerenderCurrentView() {
  if (currentView.kind === "dash") renderDash();
  else if (currentView.kind === "acknowledgements") renderAcknowledgements();
  else if (currentView.kind === "list") renderRows(currentReminders, false);
  else renderRows(currentReminders, true);
}

function bindDashActions() {
  dashContentEl?.addEventListener("click", (e) => {
    const target = (e.target as HTMLElement).closest<HTMLElement>("[data-action]");
    if (!target) return;
    const action = target.dataset.action;
    const id = target.dataset.id ?? "";
    e.preventDefault();

    switch (action) {
      case "declare": {
        const min = Number($<HTMLSelectElement>("#d-min")?.value ?? "60");
        const env = $<HTMLSelectElement>("#d-env")?.value || null;
        sessionDecl = { min, env };
        autoComposePlate();
        dashMode = "compose";
        persistTaskPlate();
        renderDash();
        break;
      }
      case "do-next": {
        const r = byId(id);
        if (!r) break;
        plateIds = [id];
        sessionDecl = { min: sizeWeight(r), env: null };
        runDoneCount = 0;
        dashMode = "run";
        persistTaskPlate();
        void ensureFlagged(r, true);
        renderDash();
        break;
      }
      case "done":
        void completeReminder(id);
        break;
      case "acknowledge":
        void acknowledgeReminder(id);
        break;
      case "flow-arrival":
        void acknowledgeReminder(id);
        break;
      case "plate-arrival":
        void plateArrival(id);
        break;
      case "complete-arrival":
        void completeArrival(id);
        break;
      case "ack-dashboard":
        void selectDashboard();
        break;
      case "add-plate":
        if (!plateIds.includes(id)) plateIds.push(id);
        persistTaskPlate();
        renderCompose();
        break;
      case "remove-plate":
        plateIds.splice(Number(target.dataset.i ?? "-1"), 1);
        persistTaskPlate();
        renderCompose();
        break;
      case "insert-breather":
        if (!plateIds.includes(id)) plateIds.splice(Number(target.dataset.i ?? "0"), 0, id);
        persistTaskPlate();
        renderCompose();
        break;
      case "start-run": {
        runDoneCount = 0;
        dashMode = "run";
        persistTaskPlate();
        const first = plateIds.length > 0 ? byId(plateIds[0]) : undefined;
        if (first) void ensureFlagged(first, true);
        renderDash();
        break;
      }
      case "cancel-compose":
        dashMode = "idle";
        persistTaskPlate();
        renderDash();
        break;
      case "run-done": {
        const currentId = plateIds[0];
        if (currentId) {
          runDoneCount += 1;
          void completeReminder(currentId).then(() => {
            const nextTask = plateIds.length > 0 ? byId(plateIds[0]) : undefined;
            if (nextTask) void ensureFlagged(nextTask, true);
            renderDash();
          });
        }
        break;
      }
      case "run-skip": {
        const skippedId = plateIds.shift();
        const skipped = skippedId ? byId(skippedId) : undefined;
        if (skipped) void ensureFlagged(skipped, false);
        toast("スキップしました(このセッションでは勧めません)");
        persistTaskPlate();
        renderDash();
        break;
      }
      case "run-stop":
        dashMode = "idle";
        persistTaskPlate();
        renderDash();
        break;
      case "finish-done":
        dashMode = "idle";
        plateIds = [];
        sessionDecl = null;
        persistTaskPlate();
        renderDash();
        break;
      case "finish-again":
        dashMode = "idle";
        plateIds = [];
        sessionDecl = null;
        persistTaskPlate();
        renderDash();
        $<HTMLSelectElement>("#d-min")?.focus();
        break;
    }
  });

  // ゾーン行の操作(チェック・🚩・タップ編集)はダッシュボード内でも有効
  dashContentEl?.addEventListener("click", (e) => {
    const target = e.target as HTMLElement;
    if (target.closest("[data-action]")) return;
    const chk = target.closest<HTMLInputElement>(".chk");
    if (chk?.dataset.reminderId) {
      e.stopPropagation();
      void completeReminder(chk.dataset.reminderId);
      return;
    }
    const flag = target.closest<HTMLElement>(".flagbtn");
    if (flag?.dataset.reminderId) {
      e.stopPropagation();
      void toggleFlagById(flag.dataset.reminderId);
      return;
    }
    const body = target.closest<HTMLElement>("[data-edit-id]");
    if (body?.dataset.editId) openEditSheet(body.dataset.editId);
  });
}

let dragCandidateId: string | null = null;
let dragPlateIndex: number | null = null;

function bindDashDnD() {
  dashContentEl?.addEventListener("dragstart", (e) => {
    const t = e.target as HTMLElement;
    const cand = t.closest<HTMLElement>("[data-drag-id]");
    if (cand?.dataset.dragId) {
      dragCandidateId = cand.dataset.dragId;
      dragPlateIndex = null;
      return;
    }
    const plate = t.closest<HTMLElement>("[data-plate-i]");
    if (plate?.dataset.plateI !== undefined) {
      dragPlateIndex = Number(plate.dataset.plateI);
      dragCandidateId = null;
    }
  });
  dashContentEl?.addEventListener("dragover", (e) => {
    if ((e.target as HTMLElement).closest("#plate-drop")) e.preventDefault();
  });
  dashContentEl?.addEventListener("drop", (e) => {
    const target = e.target as HTMLElement;
    if (!target.closest("#plate-drop")) return;
    e.preventDefault();
    const item = target.closest<HTMLElement>("[data-plate-i]");
    const insertAt = item ? Number(item.dataset.plateI) : plateIds.length;
    if (dragCandidateId) {
      if (!plateIds.includes(dragCandidateId)) plateIds.splice(insertAt, 0, dragCandidateId);
    } else if (dragPlateIndex !== null && dragPlateIndex !== insertAt) {
      const [moved] = plateIds.splice(dragPlateIndex, 1);
      plateIds.splice(Math.min(insertAt, plateIds.length), 0, moved);
    }
    dragCandidateId = null;
    dragPlateIndex = null;
    persistTaskPlate();
    renderCompose();
  });
}

/* ---------------- クイック投函(3入口・インライン) ---------------- */

type QuickKind = "task" | "remind" | "event" | "later";

function listOptionsHtml(preferredId?: string): string {
  return cachedLists
    .map(
      (l) =>
        `<option value="${escapeHtml(l.id)}" ${l.id === preferredId ? "selected" : ""}>${escapeHtml(l.title)}</option>`,
    )
    .join("");
}

function deviceTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || "the device time zone";
}

// A datetime-local input deliberately has no offset.  Constructing a Date
// from it interprets the wall-clock value in the time zone configured on this
// PC, then serializes that instant for CloudKit as UTC.
function deviceLocalDateTimeToIso(value: string): string {
  return new Date(value).toISOString();
}

function deviceLocalDateToIso(value: string): string {
  return deviceLocalDateTimeToIso(`${value}T00:00`);
}

function deviceTimeZoneHint(): string {
  return `Times use this device's time zone: ${escapeHtml(deviceTimeZone())}.`;
}

function openQuick(kind: QuickKind, opt: { heading?: string } = {}) {
  if (!quickrowEl || cachedLists.length === 0) return;
  const head = opt.heading ? `<span class="quick-heading">${escapeHtml(opt.heading)}</span>` : "";
  const sizeSel = `<select id="q-size" title="所要時間"><option value="9">小</option><option value="5" selected>中</option><option value="1">大</option></select>`;
  const cognitiveSel = `<select id="q-cognitive-load" title="認知負荷"><option value="">認知負荷: 未設定</option><option value="1">認知負荷: 軽い</option><option value="2">認知負荷: 中くらい</option><option value="3">認知負荷: 重い</option></select>`;

  let inner = "";
  if (kind === "task") {
    inner = `${head}<b>やること</b>
      <input type="text" id="q-title" placeholder="タイトル(Enterで追加)" />
      ${sizeSel}
      ${cognitiveSel}
      <input type="date" id="q-due" title="任意: 開始日(その日まで待機)" />
      <button class="primary" id="q-submit">追加</button>
      <button class="ghostbtn" id="q-close">閉じる</button>
      <span class="quick-hint">開始日なしなら「課題」へ追加します。開始日を付けると upcoming で待機し、その日に「課題」へ現れます。</span>`;
  } else if (kind === "remind") {
    inner = `${head}<b>リマインド</b>
      <input type="text" id="q-title" placeholder="タイトル" />
      ${sizeSel}
      ${cognitiveSel}
      <input type="datetime-local" id="q-due" />
      <button class="primary" id="q-submit">追加</button>
      <button class="ghostbtn" id="q-close">閉じる</button>
      <span class="quick-hint">「課題」に追加し、この時刻に鳴ります(iOS でも)。${deviceTimeZoneHint()}</span>`;
  } else if (kind === "later") {
    inner = `${head}<b>習慣</b>
      <input type="text" id="q-title" placeholder="タイトル([属性]込みで書けます)" />
      ${sizeSel}
      開始日 <input type="date" id="q-due" />
      <select id="q-repeat">
        <option value="1">毎日</option>
        <option value="7" selected>毎週</option>
        <option value="14">隔週</option>
        <option value="30">毎月(30日)</option>
      </select>
      開始後の締切+<input type="number" id="q-offset" min="0" step="1" style="width:56px" />日
      <button class="primary" id="q-submit">習慣として置く</button>
      <button class="ghostbtn" id="q-close">閉じる</button>
      <span class="quick-hint">開始日まで upcoming で待機し、その日に「習慣」へ現れます。以後は選んだ間隔で繰り返します。</span>`;
  } else {
    inner = `${head}<b>イベント</b>
      <input type="text" id="q-title" placeholder="行事名(例: 面接(C社))" />
      <input type="datetime-local" id="q-due" title="行事時刻" />
      ${LADDER.map(
        (l) =>
          `<label class="quick-ladder"><input type="checkbox" class="q-lad" value="${l.min}" checked />${l.label}</label>`,
      ).join("")}
      <button class="primary" id="q-submit">一括作成</button>
      <button class="ghostbtn" id="q-close">閉じる</button>
      <span class="quick-hint">「課題」に追加します。本番まで段階的に鳴ります。${deviceTimeZoneHint()}</span>`;
  }
  quickrowEl.dataset.kind = kind;
  quickrowEl.innerHTML = inner;
  quickrowEl.classList.add("open");
  const titleInput = $<HTMLInputElement>("#q-title");
  titleInput?.focus();
  titleInput?.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      void submitQuick();
    }
  });
  $("#q-submit")?.addEventListener("click", () => void submitQuick());
  $("#q-close")?.addEventListener("click", closeQuick);
}

function closeQuick() {
  if (!quickrowEl) return;
  quickrowEl.classList.remove("open");
  quickrowEl.innerHTML = "";
}

function addCreatedReminderToView(card: Reminder, listId: string) {
  const list = cachedLists.find((candidate) => candidate.id === listId);
  const reminder: AggregatedReminder = { ...card, listTitle: list?.title ?? "" };
  if (!allCache.some((candidate) => candidate.id === card.id)) allCache = [...allCache, reminder];
  if (list && !list.reminderIds.includes(card.id)) list.reminderIds.push(card.id);
  renderListsNav();
  if (currentView.kind === "dash") renderDash();
  else if (currentView.kind === "list" && currentView.id === listId) {
    currentReminders = [...currentReminders, reminder];
    renderRows(currentReminders, false);
  } else {
    // In the acknowledgement view, an immediately available task is not an
    // arrival. Preserve the current queue instead of fetching and replacing it.
    refreshAcknowledgementNav();
  }
}

async function submitQuick() {
  if (!quickrowEl) return;
  const kind = quickrowEl.dataset.kind as QuickKind | undefined;
  const title = $<HTMLInputElement>("#q-title")?.value.trim() ?? "";
  if (!kind || !title) return;
  const priority = Number($<HTMLSelectElement>("#q-size")?.value ?? "0");
  const cognitiveLoad = Number($<HTMLSelectElement>("#q-cognitive-load")?.value ?? "0");
  const saveQuickCognitiveLoad = async (card: Reminder) => {
    if (cognitiveLoad < 1 || cognitiveLoad > 3) return;
    const meta: ProxyMeta = { ...(metaMap[card.id] ?? {}), cognitiveLoad };
    await invoke("set_proxy_meta", { id: card.id, meta });
    metaMap[card.id] = meta;
  };

  try {
    if (kind === "later") {
      // U1/U2: upcoming に「タスク定義」を置く。発火は watch.rs が担う。
      const upcomingId = requireCollection(upcomingListId, "upcoming");
      const target = requireCollection(routineListId, "習慣");
      if (!upcomingId || !target) return;
      const d = $<HTMLInputElement>("#q-due")?.value ?? "";
      if (!d) {
        toast("開始日を入れてください");
        return;
      }
      const repeat = Number($<HTMLSelectElement>("#q-repeat")?.value ?? "0");
      const offsetRaw = $<HTMLInputElement>("#q-offset")?.value ?? "";
      await withRegistrationPause(async () => {
        const card = await invoke<Reminder>("create_reminder", {
          listId: upcomingId,
          title,
          notes: "",
          priority,
          flagged: false,
          dueDate: deviceLocalDateToIso(d),
          allDay: true, // 開始日は鳴らない担体で持つ
        });
        const meta: ProxyMeta = { targetList: target };
        if (repeat > 0) meta.repeatDays = repeat;
        if (offsetRaw !== "") meta.dueOffsetDays = Number(offsetRaw);
        await invoke("set_proxy_meta", { id: card.id, meta });
        metaMap[card.id] = meta;
      });
      toast("習慣として置きました(開始日に「習慣」へ現れます)");
    } else if (kind === "task") {
      const d = $<HTMLInputElement>("#q-due")?.value ?? "";
      const taskId = requireCollection(taskListId, "課題");
      if (!taskId) return;
      if (!d) {
        // Keep the add pane visible beneath the registration pause; it closes
        // only after the blue-ring transition has completed.
        void (async () => {
          try {
            const card = await withRegistrationPause(() => invoke<Reminder>("create_reminder", {
              listId: taskId, title, notes: "", priority, flagged: false, dueDate: null, allDay: false,
            }));
            closeQuick();
            addCreatedReminderToView(card, taskId);
            void saveQuickCognitiveLoad(card).catch((err) => console.warn("could not save cognitive load", err));
            toast("追加しました");
          } catch (err) {
            await reportMutationError(err, viewErrorEl);
          }
        })();
        return;
      } else {
        const upcomingId = requireCollection(upcomingListId, "upcoming");
        if (!upcomingId) return;
        await withRegistrationPause(async () => {
          const card = await invoke<Reminder>("create_reminder", {
            listId: upcomingId, title, notes: "", priority, flagged: false,
            dueDate: deviceLocalDateToIso(d), allDay: true,
          });
          const meta: ProxyMeta = { targetList: taskId };
          if (cognitiveLoad >= 1 && cognitiveLoad <= 3) meta.cognitiveLoad = cognitiveLoad;
          await invoke("set_proxy_meta", { id: card.id, meta });
          metaMap[card.id] = meta;
        });
        toast("開始日まで待機します。当日に行き先リストへ現れます");
      }
    } else if (kind === "remind") {
      const taskId = requireCollection(taskListId, "課題");
      if (!taskId) return;
      const d = $<HTMLInputElement>("#q-due")?.value ?? "";
      if (!d) {
        toast("日時を入れてください");
        return;
      }
      await withRegistrationPause(async () => {
        const card = await invoke<Reminder>("create_reminder", {
          listId: taskId,
          title,
          notes: "",
          priority,
          flagged: false,
          dueDate: deviceLocalDateTimeToIso(d),
          allDay: false,
        });
        await saveQuickCognitiveLoad(card);
      });
    } else {
      const taskId = requireCollection(taskListId, "課題");
      if (!taskId) return;
      const d = $<HTMLInputElement>("#q-due")?.value ?? "";
      if (!d) {
        toast("行事時刻を入れてください");
        return;
      }
      const eventTime = new Date(deviceLocalDateTimeToIso(d));
      const ladderMins = Array.from(document.querySelectorAll<HTMLInputElement>(".q-lad:checked")).map((c) =>
        Number(c.value),
      );
      const group = crypto.randomUUID();
      await withRegistrationPause(async () => {
        const main = await invoke<Reminder>("create_reminder", {
          listId: taskId,
          title,
          notes: "",
          priority: priority || 5,
          flagged: false,
          dueDate: eventTime.toISOString(),
          allDay: false,
        });
        await invoke("set_proxy_meta", { id: main.id, meta: { group } });
        metaMap[main.id] = { group };
        for (const min of ladderMins) {
          const ladderDef = LADDER.find((l) => l.min === min);
          const signal = await invoke<Reminder>("create_reminder", {
            listId: taskId,
            title: `${title}まで${ladderDef?.label.replace("前", "") ?? `${min}分`}`,
            notes: "",
            priority: 9,
            flagged: false,
            dueDate: new Date(eventTime.getTime() - min * 60000).toISOString(),
            allDay: false,
          });
          const meta: ProxyMeta = { cls: "signal", group };
          await invoke("set_proxy_meta", { id: signal.id, meta });
          metaMap[signal.id] = meta;
        }
      });
      toast("行事カード1枚+時点カードを作成しました");
    }
    closeQuick();
    await refreshCurrentView();
  } catch (err) {
    await reportMutationError(err, viewErrorEl);
  }
}

// 完遂→発生への還流(Q4)
function promptNextTask(completed: Reminder) {
  openQuick("task", {
    heading: `「${completed.title}」を完了しました。次のタスクを追加しますか?`,
  });
}

/* ---------------- views: 具体リスト / 検索 ---------------- */

async function selectList(listId: string, title: string) {
  currentView = { kind: "list", id: listId, title };
  exitEditMode();
  showContainers("rows-with-toolbar");
  renderListsNav();
  if (mainTitleEl) mainTitleEl.textContent = title;
  if (viewErrorEl) viewErrorEl.textContent = "";
  if (rowsEl) rowsEl.innerHTML = skeletonHtml();
  try {
    const reminders = await invoke<Reminder[]>("list_reminders", {
      listId,
      includeCompleted: false,
    });
    const rows = reminders.map((r) => ({ ...r, listTitle: title }));
    renderRows(rows, false, "このリストにリマインダーはありません。");
  } catch (err) {
    if (viewErrorEl) viewErrorEl.textContent = friendlyError(err);
  }
}

async function selectDashboard() {
  currentView = { kind: "dash" };
  exitEditMode();
  showContainers("dash");
  renderListsNav();
  if (mainTitleEl) mainTitleEl.textContent = "ダッシュボード";
  if (viewErrorEl) viewErrorEl.textContent = "";
  if (dashContentEl) dashContentEl.innerHTML = skeletonHtml();
  try {
    await loadProxyStore();
    await fetchAll();
    restoreTaskPlate();
    renderListsNav();
    renderDash();
  } catch (err) {
    if (viewErrorEl) viewErrorEl.textContent = friendlyError(err);
  }
}

async function selectAcknowledgements() {
  currentView = { kind: "acknowledgements" };
  exitEditMode();
  showContainers("dash");
  if (viewErrorEl) viewErrorEl.textContent = "";
  if (dashContentEl) dashContentEl.innerHTML = skeletonHtml();
  try {
    await loadProxyStore();
    await fetchAll();
    acknowledgementQueue = acknowledgementCandidates();
    arrivalDispositions = new Map();
    renderAcknowledgements();
  } catch (err) {
    if (viewErrorEl) viewErrorEl.textContent = friendlyError(err);
  }
}

async function runSearch(q: string) {
  currentView = { kind: "search", q };
  exitEditMode();
  showContainers("rows");
  renderListsNav();
  if (mainTitleEl) mainTitleEl.textContent = `検索: ${q}`;
  if (viewErrorEl) viewErrorEl.textContent = "";
  try {
    if (allCache.length === 0) {
      await loadProxyStore();
      await fetchAll();
    }
    const needle = q.toLowerCase();
    // 課題ありフィルタ(D2): 時点・習慣は具体リストでのみ見える
    const hits = allCache.filter(
      (r) =>
        isTaskCard(r) &&
        (r.title.toLowerCase().includes(needle) || r.desc.toLowerCase().includes(needle)),
    );
    renderRows(hits, true, "検索結果はありません。");
  } catch (err) {
    if (viewErrorEl) viewErrorEl.textContent = friendlyError(err);
  }
}

async function refreshCurrentView() {
  if (currentView.kind === "dash") {
    try {
      await loadProxyStore();
      await fetchAll();
      renderListsNav();
      renderDash();
    } catch (err) {
      if (viewErrorEl) viewErrorEl.textContent = friendlyError(err);
    }
  } else if (currentView.kind === "acknowledgements") {
    await selectAcknowledgements();
  } else if (currentView.kind === "list") {
    await selectList(currentView.id, currentView.title);
  } else {
    await runSearch(currentView.q);
  }
}

/* ---------------- 並び替え(具体リストのみ・HTML5 DnD) ---------------- */

function exitEditMode() {
  if (!editModeActive) return;
  editModeActive = false;
  if (editModeBtn) editModeBtn.textContent = "編集(並び替え)";
}

async function handleReorder() {
  if (currentView.kind !== "list" || !rowsEl) return;
  const listId = currentView.id;
  const ids = Array.from(rowsEl.querySelectorAll<HTMLElement>("[data-reminder-id]"))
    .map((el) => el.dataset.reminderId)
    .filter((id): id is string => Boolean(id));
  const list = cachedLists.find((l) => l.id === listId);
  if (!list) return;
  if (viewErrorEl) viewErrorEl.textContent = "";
  try {
    await withLoading(async () => {
      await invoke("reorder_list", { list, newOrder: ids });
      cachedLists = await invoke<RemindersList[]>("list_lists");
    });
  } catch (err) {
    await reportMutationError(err, viewErrorEl);
  }
}

let rowDragId: string | null = null;

function bindRowsInteractions() {
  editModeBtn?.addEventListener("click", (e) => {
    e.preventDefault();
    if (currentView.kind !== "list") return;
    editModeActive = !editModeActive;
    if (editModeBtn) editModeBtn.textContent = editModeActive ? "完了" : "編集(並び替え)";
    renderRows(currentReminders, false, "このリストにリマインダーはありません。");
  });

  rowsEl?.addEventListener("dragstart", (e) => {
    if (!editModeActive) return;
    const row = (e.target as HTMLElement).closest<HTMLElement>("[data-reminder-id]");
    rowDragId = row?.dataset.reminderId ?? null;
  });
  rowsEl?.addEventListener("dragover", (e) => {
    if (editModeActive && rowDragId) e.preventDefault();
  });
  rowsEl?.addEventListener("drop", (e) => {
    if (!editModeActive || !rowDragId || !rowsEl) return;
    e.preventDefault();
    const target = (e.target as HTMLElement).closest<HTMLElement>("[data-reminder-id]");
    const src = rowsEl.querySelector<HTMLElement>(`[data-reminder-id="${CSS.escape(rowDragId)}"]`);
    if (src && target && src !== target) {
      target.before(src);
      void handleReorder();
    }
    rowDragId = null;
  });

  rowsEl?.addEventListener("click", (e) => {
    if (editModeActive) return; // 並び替え中はタップ編集を止める
    const target = e.target as HTMLElement;

    const checkbox = target.closest<HTMLInputElement>(".chk");
    if (checkbox) {
      e.stopPropagation();
      const id = checkbox.dataset.reminderId;
      if (id) void toggleCompletedRow(id, checkbox.checked);
      return;
    }

    const flag = target.closest<HTMLElement>(".flagbtn");
    if (flag) {
      e.stopPropagation();
      const id = flag.dataset.reminderId;
      if (id) void toggleFlagById(id);
      return;
    }

    const body = target.closest<HTMLElement>("[data-edit-id]");
    if (body?.dataset.editId) openEditSheet(body.dataset.editId);
  });
}

async function toggleCompletedRow(id: string, completed: boolean) {
  const r = currentReminders.find((x) => x.id === id);
  if (!r) return;
  try {
    const patch: Partial<Reminder> = completed && r.flagged ? { completed, flagged: false } : { completed };
    await withLoading(() => invoke<Reminder>("update_reminder", { reminder: { ...r, ...patch } }));
    await refreshCurrentView();
    if (completed && clsOf(r) === "task") promptNextTask(r);
  } catch (err) {
    await reportMutationError(err, viewErrorEl);
  }
}

/* ---------------- 編集シート ---------------- */

let editingReminder: AggregatedReminder | null = null;

function toLocalDatetimeInputValue(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function findReminder(id: string): AggregatedReminder | undefined {
  return byId(id) ?? currentReminders.find((x) => x.id === id);
}

function renderEditTags(r: AggregatedReminder) {
  const box = $("#edit-tags");
  if (!box) return;
  const active = new Set(tagsOf(r));
  box.innerHTML = keyList()
    .map(
      (k) =>
        `<button type="button" class="tagchip ${active.has(k) ? "on" : ""}" data-key="${escapeHtml(k)}">${escapeHtml(k)}</button>`,
    )
    .join("");
}

function openEditSheet(id: string) {
  const r = findReminder(id);
  if (!r) return;
  editingReminder = r;
  const meta = metaOf(r);

  const setVal = (sel: string, v: string) => {
    const el = $<HTMLInputElement>(sel);
    if (el) el.value = v;
  };
  // The marker is managed by the spoiler switch, not made part of the title
  // people have to edit by hand.
  setVal("#edit-title", cleanTitle(r));
  setVal("#edit-notes", r.desc);
  setVal("#edit-size", String(r.priority));
  setVal("#edit-cognitive-load", meta.cognitiveLoad ? String(meta.cognitiveLoad) : "");
  setVal("#edit-due-date", r.dueDate ? toLocalDatetimeInputValue(new Date(r.dueDate)) : "");
  const timeZoneHint = $("#edit-time-zone");
  if (timeZoneHint) timeZoneHint.textContent = `Times use this device's time zone: ${deviceTimeZone()}.`;
  setVal("#edit-cls", meta.cls ?? "");
  setVal("#edit-purpose", meta.purpose ?? "");
  renderEditTags(r);
  // upcoming のカードだけ、発火の行き先・繰り返し・締切オフセットを見せる
  const isUpcoming = r.listId === upcomingListId;
  document.querySelectorAll<HTMLElement>(".upcoming-only").forEach((el) => {
    el.style.display = isUpcoming ? "" : "none";
  });
  if (isUpcoming) {
    const targetSel = $<HTMLSelectElement>("#edit-target");
    if (targetSel) {
      targetSel.innerHTML = cachedLists
        .filter((l) => l.id !== upcomingListId)
        .map((l) => `<option value="${escapeHtml(l.id)}">${escapeHtml(l.title)}</option>`)
        .join("");
      if (meta.targetList) targetSel.value = meta.targetList;
    }
    setVal("#edit-repeat", String(meta.repeatDays ?? 0));
    setVal("#edit-offset", meta.dueOffsetDays === null || meta.dueOffsetDays === undefined ? "" : String(meta.dueOffsetDays));
  }
  const flaggedInput = $<HTMLInputElement>("#edit-flagged");
  if (flaggedInput) flaggedInput.checked = r.flagged;
  const spoilerInput = $<HTMLInputElement>("#edit-spoiler");
  if (spoilerInput) spoilerInput.checked = isSpoilerTask(r);
  const allDayInput = $<HTMLInputElement>("#edit-all-day");
  if (allDayInput) allDayInput.checked = r.allDay;
  const listSelect = $<HTMLSelectElement>("#edit-list-id");
  if (listSelect) {
    listSelect.innerHTML = listOptionsHtml();
    listSelect.value = r.listId;
  }
  const errEl = $("#edit-error");
  if (errEl) errEl.textContent = "";

  openSheet("#edit-sheet", true);
}

async function applyEdit(patch: Partial<Reminder>) {
  if (!editingReminder) return;
  const errEl = $("#edit-error");
  if (errEl) errEl.textContent = "";
  try {
    const merged = { ...editingReminder, ...patch };
    const updated = await withLoading(() => invoke<Reminder>("update_reminder", { reminder: merged }));
    Object.assign(editingReminder, updated);
    rerenderCurrentView();
  } catch (err) {
    await reportMutationError(err, errEl);
  }
}

async function saveMeta(id: string, patch: Partial<ProxyMeta>) {
  const merged: ProxyMeta = { ...(metaMap[id] ?? {}), ...patch };
  (Object.keys(merged) as Array<keyof ProxyMeta>).forEach((k) => {
    // 0 は有効値(締切+0日=発火日当日)なので、null/undefined/空文字だけ落とす
    if (merged[k] === null || merged[k] === undefined || merged[k] === "") delete merged[k];
  });
  if (Object.keys(merged).length === 0) delete metaMap[id];
  else metaMap[id] = merged;
  try {
    await invoke("set_proxy_meta", { id, meta: merged });
  } catch (err) {
    const errEl = $("#edit-error");
    if (errEl) errEl.textContent = friendlyError(err);
  }
}

function bindEditSheet() {
  $("#edit-title")?.addEventListener("change", (e) => {
    const spoiler = $<HTMLInputElement>("#edit-spoiler")?.checked ?? false;
    void applyEdit({ title: spoilerTitle((e.target as HTMLInputElement).value, spoiler) });
  });
  $("#edit-notes")?.addEventListener("change", (e) => {
    void applyEdit({ desc: (e.target as HTMLTextAreaElement).value });
  });
  $("#edit-size")?.addEventListener("change", (e) => {
    void applyEdit({ priority: Number((e.target as HTMLSelectElement).value) });
  });
  $("#edit-cognitive-load")?.addEventListener("change", (e) => {
    if (!editingReminder) return;
    const value = Number((e.target as HTMLSelectElement).value);
    void saveMeta(editingReminder.id, { cognitiveLoad: value >= 1 && value <= 3 ? value : null });
  });
  $("#edit-flagged")?.addEventListener("change", (e) => {
    void applyEdit({ flagged: (e.target as HTMLInputElement).checked });
  });
  $("#edit-spoiler")?.addEventListener("change", (e) => {
    if (!editingReminder) return;
    void applyEdit({ title: spoilerTitle(editingReminder.title, (e.target as HTMLInputElement).checked) });
  });
  $("#edit-due-date")?.addEventListener("change", (e) => {
    const v = (e.target as HTMLInputElement).value;
    void applyEdit({ dueDate: v ? deviceLocalDateTimeToIso(v) : null });
  });
  $("#edit-all-day")?.addEventListener("change", (e) => {
    void applyEdit({ allDay: (e.target as HTMLInputElement).checked });
  });
  $("#edit-cls")?.addEventListener("change", (e) => {
    if (!editingReminder) return;
    void saveMeta(editingReminder.id, { cls: (e.target as HTMLSelectElement).value || null });
  });
  $("#edit-purpose")?.addEventListener("change", (e) => {
    if (!editingReminder) return;
    void saveMeta(editingReminder.id, { purpose: (e.target as HTMLInputElement).value || null });
  });
  // 属性タグ(U3): チップのトグルがタイトル内の [キー] を書き換える
  $("#edit-tags")?.addEventListener("click", (e) => {
    const chip = (e.target as HTMLElement).closest<HTMLElement>(".tagchip");
    if (!chip || !editingReminder) return;
    const key = chip.dataset.key ?? "";
    if (!key) return;
    const { tags, clean } = parseTags(editingReminder.title);
    const nextTags = tags.includes(key) ? tags.filter((t) => t !== key) : [...tags, key];
    const newTitle = `${nextTags.map((t) => `[${t}]`).join("")}${nextTags.length ? " " : ""}${clean}`;
    const spoiler = $<HTMLInputElement>("#edit-spoiler")?.checked ?? isSpoilerTask(editingReminder);
    void applyEdit({ title: spoilerTitle(newTitle, spoiler) }).then(() => {
      if (!editingReminder) return;
      renderEditTags(editingReminder);
      const titleInput = $<HTMLInputElement>("#edit-title");
      if (titleInput) titleInput.value = cleanTitle(editingReminder);
    });
  });
  // 右クリックで語彙からキーを削除(タイトル内のタグ自体は残る)
  $("#edit-tags")?.addEventListener("contextmenu", (e) => {
    const chip = (e.target as HTMLElement).closest<HTMLElement>(".tagchip");
    if (!chip) return;
    e.preventDefault();
    const key = chip.dataset.key ?? "";
    if (!key) return;
    if (!window.confirm(`属性キー「${key}」を語彙から削除しますか?(タイトル内の [${key}] はそのまま残ります)`)) return;
    envKeys = keyList().filter((k) => k !== key);
    void invoke("set_env_keys", { keys: envKeys });
    if (editingReminder) renderEditTags(editingReminder);
  });
  // 新しいキーの登録(U4): 語彙はローカルストアに保存
  $("#edit-add-key")?.addEventListener("click", () => {
    const k = window.prompt("新しい属性キー(例: 上長 / 思考)", "")?.trim() ?? "";
    if (!k) return;
    if (k.includes("[") || k.includes("]")) {
      toast("[ ] は使えません");
      return;
    }
    const keys = keyList();
    if (keys.includes(k)) return;
    envKeys = [...keys, k];
    void invoke("set_env_keys", { keys: envKeys });
    if (editingReminder) renderEditTags(editingReminder);
  });
  // upcoming 専用メタ(U1/U2)
  $("#edit-target")?.addEventListener("change", (e) => {
    if (!editingReminder) return;
    void saveMeta(editingReminder.id, { targetList: (e.target as HTMLSelectElement).value || null });
  });
  $("#edit-repeat")?.addEventListener("change", (e) => {
    if (!editingReminder) return;
    const v = Number((e.target as HTMLSelectElement).value);
    void saveMeta(editingReminder.id, { repeatDays: v > 0 ? v : null });
  });
  $("#edit-offset")?.addEventListener("change", (e) => {
    if (!editingReminder) return;
    const raw = (e.target as HTMLInputElement).value;
    void saveMeta(editingReminder.id, { dueOffsetDays: raw === "" ? null : Number(raw) });
  });
  $("#edit-list-id")?.addEventListener("change", async (e) => {
    const newListId = (e.target as HTMLSelectElement).value;
    await applyEdit({ listId: newListId });
    if (currentView.kind === "list" && currentView.id !== newListId) {
      closeSheet("#edit-sheet");
      await refreshCurrentView();
    }
  });
  // 分解: 子カードに割る(親子ローカル1段、目的を継承)
  $("#edit-split-btn")?.addEventListener("click", () => {
    if (!editingReminder) return;
    const parent = editingReminder;
    const title = window.prompt("子カードのタイトル(親の目的を継承します)", "");
    const t = title?.trim() ?? "";
    if (!t) return;
    void (async () => {
      try {
        const child = await withLoading(() =>
          invoke<Reminder>("create_reminder", {
            listId: parent.listId,
            title: t,
            notes: "",
            priority: 9,
            flagged: false,
            dueDate: null,
            allDay: false,
          }),
        );
        const meta: ProxyMeta = { parent: parent.id };
        const parentPurpose = metaOf(parent).purpose;
        if (parentPurpose) meta.purpose = parentPurpose;
        await invoke("set_proxy_meta", { id: child.id, meta });
        metaMap[child.id] = meta;
        toast("子カードを作成しました(親子はローカルで1段)");
        await refreshCurrentView();
      } catch (err) {
        await reportMutationError(err, $("#edit-error"));
      }
    })();
  });
  $("#edit-delete-btn")?.addEventListener("click", () => {
    if (!editingReminder) return;
    const reminder = editingReminder;
    const errEl = $("#edit-error");
    if (!window.confirm(`「${reminder.title}」を削除しますか?この操作は取り消せません。`)) return;
    void (async () => {
      try {
        await withLoading(() => invoke("delete_reminder", { reminder }));
        closeSheet("#edit-sheet");
        await refreshCurrentView();
      } catch (err) {
        await reportMutationError(err, errEl);
      }
    })();
  });
  $("#edit-close-btn")?.addEventListener("click", () => closeSheet("#edit-sheet"));
}

/* ---------------- navigation bindings ---------------- */

function bindNavigation() {
  $("#side-toggle")?.addEventListener("click", () => {
    userSidebarCollapsed = !userSidebarCollapsed;
    setSidebarCollapsed(compactWindowQuery.matches || userSidebarCollapsed, true);
  });
  $("#dashboard-nav-item")?.addEventListener("click", (e) => {
    e.preventDefault();
    if (searchInputEl) searchInputEl.value = "";
    void selectDashboard();
  });
  $("#acknowledgements-nav-item")?.addEventListener("click", (e) => {
    e.preventDefault();
    if (searchInputEl) searchInputEl.value = "";
    void selectAcknowledgements();
  });
  listsListEl?.addEventListener("click", (e) => {
    const target = e.target as HTMLElement;
    // アイコンクリック = 集計対象のトグル(メモ系リストの逃し先)
    const badge = target.closest<HTMLElement>("[data-exclude-id]");
    if (badge?.dataset.excludeId) {
      e.preventDefault();
      e.stopPropagation();
      const id = badge.dataset.excludeId;
      const excluded = !excludedLists.has(id);
      if (excluded) excludedLists.add(id);
      else excludedLists.delete(id);
      void invoke("set_list_excluded", { listId: id, excluded });
      renderListsNav();
      toast(excluded ? "集計対象から外しました(ダッシュボードに出ません)" : "集計対象に戻しました");
      if (currentView.kind === "dash") renderDash();
      return;
    }
    const listLink = target.closest<HTMLElement>(".list-item");
    if (!listLink) return;
    e.preventDefault();
    const listId = listLink.dataset.listId;
    const title = listLink.textContent?.replace(/\d+$/, "").trim() ?? "";
    if (listId) {
      if (searchInputEl) searchInputEl.value = "";
      const list = cachedLists.find((l) => l.id === listId);
      void selectList(listId, list?.title ?? title);
    }
  });

  searchInputEl?.addEventListener("input", () => {
    const q = searchInputEl.value.trim();
    if (!q) {
      if (currentView.kind === "search") void selectDashboard();
      return;
    }
    void runSearch(q);
  });

  $("#quick-task-btn")?.addEventListener("click", (e) => {
    e.preventDefault();
    openQuick("task");
  });
  $("#quick-remind-btn")?.addEventListener("click", (e) => {
    e.preventDefault();
    openQuick("remind");
  });
  $("#quick-event-btn")?.addEventListener("click", (e) => {
    e.preventDefault();
    openQuick("event");
  });
  $("#quick-later-btn")?.addEventListener("click", (e) => {
    e.preventDefault();
    openQuick("later");
  });
}

/* ---------------- boot / auth ---------------- */

let eventListenerBound = false;

async function onReady() {
  setStatus("");
  if (!eventListenerBound) {
    eventListenerBound = true;
    bindNavigation();
    bindRowsInteractions();
    bindEditSheet();
    bindDashActions();
    bindDashDnD();
    // ポーラーの通知発火・時点カード自動完了を画面に反映する
    void listen("reminders-changed", () => {
      void refreshCurrentView();
    });
    void listen<string>("reminder-arrived", () => {
      void (async () => {
        // The native toast has already brought the window forward. Land on
        // its dedicated acknowledgement screen without completing the task.
        await selectAcknowledgements();
      })();
    });
  }
  if (listsErrorEl) listsErrorEl.textContent = "";
  try {
    await loadLists();
    await selectDashboard();
  } catch (err) {
    if (listsErrorEl) listsErrorEl.textContent = friendlyError(err);
  }
}

function bindLoginForm() {
  const form = $<HTMLFormElement>("#login-form");
  const errorEl = $("#login-error");
  form?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const appleId = $<HTMLInputElement>("#login-apple-id")?.value.trim() ?? "";
    const password = $<HTMLInputElement>("#login-password")?.value ?? "";
    if (errorEl) errorEl.textContent = "";
    try {
      const result = await invoke<LoginResult>("login", { appleId, password });
      if (result.status === "two_factor_required") {
        closeSheet("#login-sheet");
        openSheet("#two-factor-sheet", false);
      } else {
        closeSheet("#login-sheet");
        await onReady();
      }
    } catch (err) {
      if (errorEl) errorEl.textContent = String(err);
    }
  });
}

function bindTwoFactorForm() {
  const form = $<HTMLFormElement>("#two-factor-form");
  const errorEl = $("#two-factor-error");
  form?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const code = $<HTMLInputElement>("#two-factor-code")?.value.trim() ?? "";
    if (errorEl) errorEl.textContent = "";
    try {
      await invoke("submit_two_factor_code", { code });
      closeSheet("#two-factor-sheet");
      await onReady();
    } catch (err) {
      if (errorEl) errorEl.textContent = String(err);
    }
  });
}

async function boot() {
  bindLoginForm();
  bindTwoFactorForm();
  setStatus("<p>セッションを確認しています…</p>");

  try {
    promptToPinTaskbarOnce(await invoke<ProxyStore>("get_proxy_store"));
  } catch (err) {
    // This is only a one-time convenience hint; continue to login normally
    // if the local configuration directory is not available yet.
    console.warn("could not check taskbar pin prompt", err);
  }

  const appleId = await invoke<string | null>("get_persisted_apple_id");
  if (!appleId) {
    setStatus("<p>ログインしてください。</p>");
    openSheet("#login-sheet", false);
    return;
  }

  let resumed = false;
  try {
    resumed = await invoke<boolean>("try_resume", { appleId });
  } catch (err) {
    // A resume failure must never strand the app behind a loading screen.
    // The persisted session is only a convenience; interactive login remains
    // the safe recovery path.
    console.warn("could not resume session; showing login", err);
  }
  if (resumed) {
    await onReady();
    return;
  }

  setStatus("<p>再ログインが必要です。</p>");
  const idInput = $<HTMLInputElement>("#login-apple-id");
  if (idInput) idInput.value = appleId;
  openSheet("#login-sheet", false);
}

void boot();
