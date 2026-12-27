const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];
const SIDEBAR_COLLAPSED_KEY = "xyzSidebarCollapsed";
const QUEUE_KEY = "xyzPlaybackQueue";
const LAST_EPISODE_KEY = "xyzLastEpisode";
const POSITION_PREFIX = "xyzPlaybackPosition:";
const AUTO_ADVANCE_KEY = "xyzAutoAdvance";
const HISTORY_KEY = "xyzListenHistory";       // 收听历史表（数组，最近在前，默认 30 条）
const BLOCKED_DISCOVER_KEY = "xyzBlockedDiscover"; // 为你精选拉黑名单（Apple collectionId / feedUrl 数组）
const HISTORY_LIMIT = 30;
const HISTORY_MIN_SECONDS = 30;                // 累计听满 30 秒才计入历史表
const HISTORY_TAIL_SECONDS = 180;             // 最后 3 分钟：不再计入历史表，已有记录移除
const SUMMARY_PROVIDERS = [
  { id: "qwen", label: "Qwen", keyField: "summaryQwenApiKey" },
  { id: "doubao", label: "豆包", keyField: "summaryDoubaoApiKey" },
  { id: "deepseek", label: "DeepSeek", keyField: "summaryDeepseekApiKey" },
  { id: "kimi", label: "Kimi", keyField: "summaryKimiApiKey" },
  { id: "glm", label: "GLM", keyField: "summaryGlmApiKey" }
];

const state = {
  route: "discover",
  subscriptions: [],          // RSS 订阅列表（feed 对象数组，来自 feed-list）
  subscribedFeedUrls: new Set(),
  blockedDiscover: new Set(), // 为你精选拉黑名单（id/feedUrl，启动时从 localStorage 回填）
  current: null,
  settings: null,
  settingsTab: "files",
  searchKeyword: "",
  searchResults: null,        // feed-search 结果（{kind, feedUrl?, results?, portals?}）
  searchError: "",
  searchRequest: 0,
  podcastView: null,
  episodeView: null,
  currentTranscriptPath: "",
  currentTranscriptEpisodeId: "",
  currentTranscriptSegments: [],
  currentSummaryPath: "",
  summaryHistory: new Map(),
  summaryPromptDrafts: [],
  summaryPromptEditorId: "",
  queue: [],
  autoAdvance: true,
  playRequest: 0,
  playPending: false,
  pendingPosition: null,
  pendingPositionResume: false,
  lastProgressWrite: 0,
  playedAt: new Map(),        // 本地收听历史：eid -> playedAt ISO 字符串
  listenHistory: [],         // 收听历史表（数组，最近在前，默认 30 条）
  listenedSeconds: 0,         // 当前单集累计收听秒数（达 HISTORY_MIN_SECONDS 才入历史表）
  listenedEid: "",           // 正在计时的单集 eid（与当前播放单集比对，防串台）
  advancingQueue: false,
  nativeStatus: null,        // Native Host 状态缓存（懒加载，首次使用时填充）
  nativeStatusPromise: null  // 检测中的 Promise（防重复检测）
};

const routeMeta = {
  discover: ["EXPLORE", "发现"],
  search: ["FIND YOUR NEXT STORY", "搜索订阅"],
  subscriptions: ["YOUR LIBRARY", "我的订阅"],
  queue: ["MY QUEUE", "我的队列"],
  history: ["KEEP LISTENING", "继续收听"],
  settings: ["PREFERENCES", "设置"]
};

function send(type, payload = {}) {
  return new Promise((resolve, reject) => {
    chrome.runtime.sendMessage({ type, ...payload }, (response) => {
      if (chrome.runtime.lastError) return reject(new Error(chrome.runtime.lastError.message));
      if (!response?.ok) return reject(new Error(response?.error || "请求失败"));
      resolve(response.data);
    });
  });
}

// 懒加载：只在真正需要本地服务时检测，结果缓存到 state.nativeStatus
async function ensureNativeHost() {
  if (state.nativeStatus) return state.nativeStatus;
  if (state.nativeStatusPromise) return state.nativeStatusPromise;
  state.nativeStatusPromise = send("get-native-host-status").then((status) => {
    state.nativeStatus = status;
    state.nativeStatusPromise = null;
    return status;
  }).catch((error) => {
    state.nativeStatusPromise = null;
    throw error;
  });
  return state.nativeStatusPromise;
}

function esc(value) {
  return String(value ?? "").replace(/[&<>'"]/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "'": "&#39;", '"': "&quot;" }[char]));
}

function summaryRecordOf(item) {
  return state.summaryHistory.get(episodeIdOf(item)) || null;
}

function summaryActionButton(item, className, actionAttribute) {
  const eid = episodeIdOf(item);
  const completed = Boolean(eid && state.summaryHistory.has(eid));
  return `<button
    class="${className}${completed ? " is-complete" : ""}"
    ${actionAttribute}
    ${eid ? `data-summary-eid="${esc(eid)}"` : ""}
    title="${completed ? "已有总结，再次点击可重新生成" : "生成 AI 总结"}"
  >${completed ? "已 AI 总结" : "AI 总结"}</button>`;
}

// 文字稿标签固定为 ASR 转写。
function transcriptActionLabel() {
  return "ASR 转写";
}

function refreshSummaryIndicators(episodeId = "") {
  const eid = String(episodeId || "");
  $$("[data-summary-eid]").forEach((button) => {
    if (button.dataset.summaryEid !== eid) return;
    button.classList.add("is-complete");
    button.textContent = "已 AI 总结";
    button.title = "已有总结，再次点击可重新生成";
  });
  if (episodeIdOf(state.current) === eid) updatePlayerLinkButtons(state.current);
}

function moreActions(content, className = "") {
  if (!content) return "";
  return `<details class="action-menu ${className}">
    <summary class="more-button" title="更多操作" aria-label="更多操作">⋮</summary>
    <div class="action-menu-panel" role="menu">${content}</div>
  </details>`;
}

function queueActions(item, attribute) {
  // 「加入队列」已上提为单集行顶层按钮「添加队列」，⋮ 菜单只留「下一首播放」避免重复
  if (!episodeIdOf(item)) return "";
  return `<button ${attribute}="queue-next" role="menuitem">下一首播放</button>`;
}

function closeActionMenu(target) {
  target?.closest(".action-menu")?.removeAttribute("open");
}

// feed 数据形态直接消费（episode 对象自带 media.source.url 等字段）。

function imageOf(item) {
  return item?.podcast?.image?.picUrl || item?.podcast?.image?.middlePicUrl || item?.podcast?.cover?.url
    || item?.podcast?.imageUrl || item?.image?.picUrl || item?.imageUrl
    || item?.image || item?.podcast?.image || "";
}

function titleOf(item) {
  return item?.title || item?.name || item?.podcast?.title || item?.podcast?.name || "未命名节目";
}

// feed 数据无收听数/评论数，单集卡片直接用 feed 自带字段渲染。

// feed 归一化数据的 id 是 guid（小宇宙形如 https://www.xiaoyuzhoufm.com/episode/<eid>），
// 这里统一提取出 24 位十六进制 ID。
function hexIdFromGuid(value) {
  const match = String(value ?? "").match(/([0-9a-f]{24})/i);
  return match ? match[1] : "";
}

function podcastIdOf(item) {
  return item?.pid || item?.podcast?.pid || item?.podcast?.id
    || (item?.type === "PODCAST" ? (item.id || "") : "")
    || hexIdFromGuid(item?.feedUrl)
    || (item?.type === "FEED" ? item.url : "")
    || "";
}

function episodeIdOf(item) {
  return item?.eid || item?.episode?.eid || item?.episode?.id
    || (item?.type === "EPISODE" ? item.id : "")
    || (item?.type === "EPISODE" ? hexIdFromGuid(item.id) : "")
    || hexIdFromGuid(item?.id)
    || item?.id || ""; // feed 单集 id 即 guid；非小宇宙源（荔枝/喜马等）guid 无 24 位 hex，用 guid 兜底作播放/进度键
}

function podcastOf(item) {
  return item?.podcast && podcastIdOf(item.podcast) ? item.podcast : item;
}

function audioOf(item) {
  return item?.media?.source?.url || item?.media?.url || item?.enclosure?.url || item?.audioUrl || item?.url || "";
}

function episodeContentOf(item) {
  const html = String(item?.shownotes || "");
  if (html) {
    const documentValue = new DOMParser().parseFromString(html, "text/html");
    documentValue.querySelectorAll("[data-timestamp]").forEach((node) => {
      const seconds = Number(node.getAttribute("data-timestamp"));
      const label = Number.isFinite(seconds) ? formatTime(seconds) : "";
      if (label && !String(node.textContent || "").includes(label)) {
        node.prepend(`${label} `);
      }
      node.after(" ");
    });
    documentValue.querySelectorAll("br").forEach((node) => node.replaceWith("\n"));
    documentValue.querySelectorAll("p, li, h1, h2, h3, h4")
      .forEach((node) => node.append("\n"));
    const content = String(documentValue.body.textContent || "")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
    if (content) return content;
  }
  const plain = item?.description || item?.brief || item?.introduction || "";
  return String(plain).replace(/\\n/g, "\n").trim();
}

function durationOf(item) {
  const value = Number(item?.duration || item?.media?.duration || 0);
  return Number.isFinite(value) && value > 0 ? value : 0;
}

function audioExtensionOf(item) {
  try {
    const extension = new URL(audioOf(item)).pathname.match(/\.(mp3|m4a|wav|ogg|flac|aac|aiff|wma|webm)$/i)?.[1];
    return extension ? `.${extension.toLowerCase()}` : ".m4a";
  } catch {
    return ".m4a";
  }
}

function filenamePart(value, fallback) {
  const clean = String(value || fallback).replace(/[\\/:*?"<>|]/g, "_").replace(/\s+/g, " ").trim();
  return clean || fallback;
}

function audioFilenameOf(item) {
  const extension = audioExtensionOf(item);
  const filename = `${filenamePart(item?.podcast?.title || item?.podcast?.name, "播客")} - ${filenamePart(titleOf(item), "单集")}`;
  return `${filename.slice(0, 160)}${extension}`;
}

function formatTime(seconds) {
  if (!Number.isFinite(seconds)) return "0:00";
  return XYZEpisodeContent.formatTimestamp(seconds);
}

function notify(message) {
  const toast = $("#toast");
  toast.textContent = message;
  toast.classList.add("is-visible");
  clearTimeout(notify.timer);
  notify.timer = setTimeout(() => toast.classList.remove("is-visible"), 2600);
}

function setTranscriptionStatus(message = "", type = "pending") {
  const status = $("#transcription-status");
  status.hidden = !message;
  status.textContent = message;
  status.title = message;
  status.style.color = type === "success" ? "#377551" : type === "error" ? "#9a5146" : "#8a6a16";
}

function setSidebarCollapsed(collapsed) {
  document.body.classList.toggle("sidebar-collapsed", collapsed);
  const toggle = $("#sidebar-toggle");
  toggle.setAttribute("aria-expanded", String(!collapsed));
  toggle.title = collapsed ? "展开侧栏" : "折叠侧栏";
  toggle.querySelector(".sr-only").textContent = toggle.title;
  toggle.querySelector('[aria-hidden="true"]').textContent = collapsed ? "›" : "‹";
  localStorage.setItem(SIDEBAR_COLLAPSED_KEY, String(collapsed));
}

function setRoute(route) {
  state.podcastView = null;
  state.episodeView = null;
  state.route = route;
  $$(".nav-item").forEach((item) => item.classList.toggle("is-active", item.dataset.route === route));
  const [eyebrow, title] = routeMeta[route];
  $("#route-eyebrow").textContent = eyebrow;
  $("#route-title").textContent = title;
  $("#back-button").hidden = true;
  renderRoute();
}

// 顶栏固定显示"本地模式"（无平台登录态）。
function markConnection() {
  const node = $("#connection-state");
  node.classList.add("is-online");
  $("#connection-state em").textContent = "本地模式";
}

function renderRoute() {
  const root = $("#page-content");
  if (state.episodeView) return renderEpisodePage(root);
  if (state.podcastView) return renderPodcastPage(root);
  if (state.route === "search") return renderSearchPage(root);
  if (state.route === "subscriptions") return renderSubscriptionsPage(root);
  if (state.route === "queue") return renderQueuePage(root);
  if (state.route === "history") return renderHistoryPage(root);
  if (state.route === "settings") return renderSettingsPage(root);
  return renderDiscoverPage(root);
}

function renderDiscoverPage(root) {
  root.innerHTML = `
    <section class="hero">
      <div><div class="route-eyebrow">THE DAILY FREQUENCY</div><h1>今天，听点<br /><span>不一样的。</span></h1><p>从精选节目、热门单集和你可能喜欢的声音里，挑一段刚好适合此刻的陪伴。</p></div>
      <div class="hero-figure" aria-hidden="true"></div>
    </section>
    <div class="section-heading"><h2>为你精选</h2><div class="heading-actions"><span>CURATED FOR YOU</span><button id="refresh-discover" class="refresh-button" type="button" title="刷新推荐" aria-label="刷新推荐">↻</button></div></div>
    <div id="discover-feed" class="feed-grid"><div class="loading">正在接收今天的声音……</div></div>`;
  $("#refresh-discover").addEventListener("click", () => {
    const button = $("#refresh-discover");
    if (button.classList.contains("is-spinning")) return;
    button.classList.add("is-spinning");
    loadDiscovery()
      .finally(() => button.classList.remove("is-spinning"));
  });
  loadDiscovery();
}

// 发现页：feed-discover 随机热点 15（iTunes 关键词池+可选榜单），无需登录。
// exclude 传拉黑名单 ∪ 已订阅 feedUrl，后台挑选时剔除（已订阅的不再推荐，替补补足数量）。
async function loadDiscovery() {
  const holder = $("#discover-feed");
  const setHolder = (html) => { if ($("#discover-feed") === holder) holder.innerHTML = html; };
  setHolder('<div class="loading">正在从 iTunes 目录挑选今天的 15 个节目……</div>');
  try {
    const result = await send("feed-discover", { limit: 15, exclude: [...state.blockedDiscover, ...state.subscribedFeedUrls] });
    // 双保险：即便后台漏滤，已拉黑/已订阅条目也不上屏
    const picks = (Array.isArray(result?.picks) ? result.picks : [])
      .filter((item) => !isBlockedDiscoverItem(item) && !isSubscribedDiscoverItem(item));
    if (!picks.length) {
      setHolder('<div class="empty">暂时没有挑到节目，点右上角 ↻ 再试一次。</div>');
      return;
    }
    holder.innerHTML = picks.map((item, i) => discoverCard(item, i)).join("");
    bindDiscoverCards(holder, picks);
  } catch (error) {
    setHolder(`<div class="empty">${esc(error.message)}<br /><button class="mini-button" data-discover-retry>重试</button></div>`);
    holder.querySelector("[data-discover-retry]")?.addEventListener("click", loadDiscovery);
  }
}

// 热点卡片： iTunes 目录条目（name/artist/appleUrl/feedUrl/blockedFeed）
function discoverCard(item, index) {
  const image = item.image || "";
  const subscribed = state.subscribedFeedUrls.has(item.feedUrl || "") && Boolean(item.feedUrl);
  const blockedNote = item.blockedFeed
    ? '<span class="field-hint">小宇宙官方 feed 受限，订阅请粘节目页链接</span>'
    : "";
  const actions = item.feedUrl
    ? `<button class="mini-button" data-discover-action="subscribe" ${subscribed ? "disabled" : ""}>${subscribed ? "已订阅" : "订阅"}</button>`
    : item.appleIdOnly
      ? `<button class="mini-button" data-discover-action="subscribe-id" data-apple-id="${esc(item.id)}">订阅（自动反查）</button>`
      : "";
  // 拉黑按钮：订阅/反查订阅之后，命中黑名单的节目不再出现在为你精选
  const blockButton = item.id
    ? '<button class="mini-button is-danger" data-discover-action="block" title="拉黑后该节目不再出现在为你精选">拉黑</button>'
    : "";
  return `<article class="podcast-card" data-index="${index}">
    <div class="cover">${image ? `<img src="${esc(image)}" alt="" loading="lazy" />` : ""}</div>
    <div class="card-main">
      <div class="card-copy"><strong title="${esc(item.name)}">${esc(item.name)}</strong><span class="field-hint">${esc(item.artist || "")}</span>${blockedNote}</div>
      <div class="card-actions">
        ${item.appleUrl ? `<a class="mini-button" href="${esc(item.appleUrl)}" target="_blank" rel="noreferrer">在 Apple 播客打开 ↗</a>` : ""}
        ${actions}
        ${blockButton}
        ${item.note ? `<span class="field-hint">${esc(item.note)}</span>` : ""}
      </div>
    </div>
  </article>`;
}

// 拉黑匹配（与 feed_discover.js 的 isBlockedPick 同语义）：id 或 feedUrl 任一命中即视为已拉黑。
function isBlockedDiscoverItem(item) {
  if (!item) return false;
  return state.blockedDiscover.has(String(item.id ?? ""))
    || Boolean(item.feedUrl && state.blockedDiscover.has(String(item.feedUrl)));
}

// 已订阅匹配：feedUrl 命中订阅集合即视为已订阅（发现页不再展示）。
function isSubscribedDiscoverItem(item) {
  if (!item?.feedUrl) return false;
  return state.subscribedFeedUrls.has(String(item.feedUrl));
}

// 为你精选拉黑名单读写：localStorage 键 xyzBlockedDiscover（JSON 数组），启动时回填 state。
function loadBlockedDiscover() {
  const list = readPlaybackValue(BLOCKED_DISCOVER_KEY, []);
  state.blockedDiscover = new Set(Array.isArray(list) ? list.filter((value) => typeof value === "string" && value) : []);
}

function blockDiscoverItem(item) {
  const keys = [item.id, item.feedUrl].map((value) => String(value ?? "")).filter(Boolean);
  for (const key of keys) state.blockedDiscover.add(key);
  writePlaybackValue(BLOCKED_DISCOVER_KEY, [...state.blockedDiscover]);
}

// ── 备份设置（保存/恢复）──────────────────────────────────────────────
// 备份 = 单文件 JSON（poddesk-backup.json，本地服务落盘到用户选定目录）。
// 内容：订阅元信息（不含单集，恢复后联网刷新）、设置（不含 Key 明文）、
// 收听历史、拉黑名单、队列、播放进度、上次播放、AI 总结记录。
// 恢复 = 覆盖当前数据（confirm 确认后写回 storage/localStorage 并重载界面）。

const BACKUP_APP = "PodDesk";
const BACKUP_VERSION = 1;

async function collectBackupData() {
  const [settings, summaryHistory, feeds] = await Promise.all([
    send("get-settings"),
    send("get-summary-history"),
    send("feeds-export")
  ]);
  // 播放进度：遍历 xyzPlaybackPosition:* 前缀键（与 loadPlayedAtIndex 同扫描方式）
  const positions = {};
  for (let index = 0; index < localStorage.length; index += 1) {
    const key = localStorage.key(index);
    if (!key?.startsWith(POSITION_PREFIX)) continue;
    const value = readPlaybackValue(key, null);
    if (value !== null) positions[key.slice(POSITION_PREFIX.length)] = value;
  }
  return {
    settings,
    summaryHistory,
    feeds: Array.isArray(feeds) ? feeds : [],
    listenHistory: readPlaybackValue(HISTORY_KEY, []),
    blockedDiscover: readPlaybackValue(BLOCKED_DISCOVER_KEY, []),
    queue: readPlaybackValue(QUEUE_KEY, []),
    autoAdvance: readPlaybackValue(AUTO_ADVANCE_KEY, true) === true,
    positions,
    lastEpisode: readPlaybackValue(LAST_EPISODE_KEY, null)
  };
}

async function saveBackup() {
  const button = $("#backup-save-button");
  const status = $("#backup-status");
  button.disabled = true;
  status.textContent = "正在收集数据并写入备份文件……";
  try {
    const data = await collectBackupData();
    await ensureNativeHost();
    const backup = {
      app: BACKUP_APP,
      backupVersion: BACKUP_VERSION,
      createdAt: new Date().toISOString(),
      extensionVersion: chrome.runtime.getManifest?.().version || "",
      counts: {
        feeds: data.feeds.length,
        blocked: Array.isArray(data.blockedDiscover) ? data.blockedDiscover.length : 0,
        queue: Array.isArray(data.queue) ? data.queue.length : 0
      },
      data
    };
    const result = await send("backup-write", { directory: "", backup });
    status.textContent = `已保存：${result.path}`;
    notify("备份已保存");
  } catch (error) {
    status.textContent = error.message;
    notify(error.message);
  } finally {
    button.disabled = false;
  }
}

async function restoreBackup() {
  if (!confirm("恢复将覆盖当前的订阅、设置、收听历史、拉黑名单、队列与播放进度，且不可撤销。确定继续？")) return;
  const button = $("#backup-restore-button");
  const status = $("#backup-status");
  button.disabled = true;
  status.textContent = "正在选择备份文件……";
  try {
    const pick = await send("backup-pick-file");
    status.textContent = "正在读取备份……";
    const { path, backup } = await send("backup-read", { path: pick.path });
    const data = backup.data || {};

    // 订阅：重建 feed 对象（episodes 置空），随后逐个联网刷新拉单集
    await send("feeds-import", { feeds: data.feeds || [] });
    // 设置（不含 Key，Key 仍由本地服务系统凭据存储管理）
    if (data.settings && typeof data.settings === "object") {
      state.settings = await send("update-settings", { settings: data.settings });
    }
    // AI 总结记录
    if (data.summaryHistory && typeof data.summaryHistory === "object") {
      await send("set-summary-history", { history: data.summaryHistory });
      state.summaryHistory = new Map(Object.entries(data.summaryHistory));
    }
    // localStorage 系：历史/拉黑/队列/自动续播/进度/上次播放
    if (Array.isArray(data.listenHistory)) writePlaybackValue(HISTORY_KEY, data.listenHistory);
    if (Array.isArray(data.blockedDiscover)) writePlaybackValue(BLOCKED_DISCOVER_KEY, data.blockedDiscover);
    if (Array.isArray(data.queue)) writePlaybackValue(QUEUE_KEY, data.queue);
    if (typeof data.autoAdvance === "boolean") writePlaybackValue(AUTO_ADVANCE_KEY, data.autoAdvance);
    if (data.positions && typeof data.positions === "object") {
      for (const [eid, seconds] of Object.entries(data.positions)) {
        writePlaybackValue(POSITION_PREFIX + eid, seconds);
      }
    }
    if (data.lastEpisode && typeof data.lastEpisode === "object") {
      writePlaybackValue(LAST_EPISODE_KEY, data.lastEpisode);
    }

    // 回填内存状态并重载界面
    loadBlockedDiscover();
    loadListenHistory();
    state.queue = readQueue();
    state.autoAdvance = readPlaybackValue(AUTO_ADVANCE_KEY, true) === true;
    state.playedAt = new Map();
    loadPlayedAtIndex();
    await loadSubscriptionFeeds();
    renderRoute();
    status.textContent = `已从 ${path} 恢复（${backup.createdAt || "未知时间"}）`;
    notify("备份已恢复");
    // 联网刷新订阅拉单集（备份不含单集）；失败不阻断恢复，提示用户手动刷新
    send("feed-refresh", {}).then((result) => {
      notify(result?.refreshed ? `已刷新 ${result.refreshed}/${result.total} 个订阅的单集` : "订阅已恢复，单集刷新无更新");
    }).catch(() => {
      notify("订阅已恢复，单集刷新失败，请到「我的订阅」手动刷新");
    });
  } catch (error) {
    status.textContent = error.message;
    notify(error.message);
  } finally {
    button.disabled = false;
  }
}

function bindDiscoverCards(holder, picks) {
  // 卡片主体可点进节目页（与订阅页卡片、.podcast-card 的 cursor:pointer 一致）：
  // 已订阅直接开单集列表，未订阅由 openPodcast 提示订阅途径；按钮/外链各自 stopPropagation 或自带默认行为。
  $$(".podcast-card", holder).forEach((card) => card.addEventListener("click", (event) => {
    if (event.target.closest("button, a, [data-discover-action]")) return;
    const item = picks[Number(card.dataset.index)];
    if (item) openPodcast(item);
  }));
  $$("[data-discover-action]", holder).forEach((button) => button.addEventListener("click", async (event) => {
    event.stopPropagation();
    const item = picks[Number(button.closest(".podcast-card").dataset.index)];
    if (!item) return;
    if (button.dataset.discoverAction === "block") {
      // 拉黑：入黑名单（localStorage 持久）并从当前视图移除，重排剩余卡片 index 后重绑。
      // 直接摘除卡片节点（不重渲），保留剩余卡片已绑的监听与 index。
      blockDiscoverItem(item);
      const index = Number(button.closest(".podcast-card")?.dataset.index ?? -1);
      if (index !== -1) {
        picks.splice(index, 1);
        button.closest(".podcast-card")?.remove();
        if (!picks.length) holder.innerHTML = '<div class="empty">这一批推荐都被拉黑了，点右上角 ↻ 换一批。</div>';
      }
      notify(`已拉黑「${item.name || item.id}」，不会再出现在为你精选`);
      return;
    }
    button.disabled = true;
    try {
      if (button.dataset.discoverAction === "subscribe" && item.feedUrl) {
        await addFeedSubscribe(item.feedUrl, button);
      } else if (button.dataset.discoverAction === "subscribe-id" && item.id) {
        // 榜单条目无 feedUrl：按 Apple ID 反查 feedUrl 再订阅
        button.textContent = "反查中…";
        const lookup = await send("feed-search", { query: item.id, mode: "lookup" });
        const feedUrl = lookup?.results?.find((r) => !r.blockedFeed)?.feedUrl;
        if (!feedUrl) throw new Error("Apple ID 反查未返回可用 feed（可能被白名单限制）");
        await addFeedSubscribe(feedUrl, button);
      }
    } catch (error) {
      button.disabled = false;
      button.textContent = "订阅";
      notify(error.message);
    }
  }));
}

// 侧边栏「随机播放」：从已订阅节目里按权重随机挑一集播放（单集数据来自本地存储）。
// 权重分层（互斥，按优先级判定）：继续收听表里=中低；已播放但不在表里=最低；
// 未播放按 pubDate 新旧分——窗口内=新节目（最高），窗口外=往期（中）。
const RANDOM_WEIGHTS = { played: 1, history: 2, past: 3, fresh: 4 };
const RANDOM_FRESH_WINDOW_DAYS = 14; // 「新节目」时间窗（天），可调

// 单集随机权重（纯函数，便于测试）：historyEids/playedAt 为当前继续收听表与已播放索引
function randomEpisodeWeight(ep, historyEids, playedAt, now = Date.now()) {
  const eid = episodeIdOf(ep);
  if (historyEids.has(eid)) return RANDOM_WEIGHTS.history;
  if (playedAt.has(eid)) return RANDOM_WEIGHTS.played;
  const published = Date.parse(ep.pubDate || ep.publishedAt || ep.createdAt || "");
  const windowMs = RANDOM_FRESH_WINDOW_DAYS * 86400 * 1000;
  return Number.isFinite(published) && now - published <= windowMs
    ? RANDOM_WEIGHTS.fresh
    : RANDOM_WEIGHTS.past;
}

async function playRandomFromSubscriptions() {
  const episodes = await send("episodes-list", {}); // 全部订阅的单集（本地存储）
  const list = (Array.isArray(episodes) ? episodes : []).filter((ep) => episodeIdOf(ep) && audioOf(ep));
  if (!list.length) throw new Error("订阅里还没有可播放的单集，先去添加订阅或刷新");
  const historyEids = new Set(state.listenHistory.map((entry) => entry.eid));
  const weights = list.map((ep) => randomEpisodeWeight(ep, historyEids, state.playedAt));
  const total = weights.reduce((sum, w) => sum + w, 0);
  let roll = Math.random() * total; // 加权轮盘赌：权重越大越可能被选中
  let picked = list[list.length - 1];
  for (let i = 0; i < list.length; i += 1) {
    roll -= weights[i];
    if (roll < 0) { picked = list[i]; break; }
  }
  await playEpisode(picked);
  const feed = state.subscriptions.find((entry) => entry.url === picked.feedUrl);
  notify(feed ? `随机播放「${feed.title}」· ${titleOf(picked)}` : `随机播放「${titleOf(picked)}」`);
}

// 订阅一个 feed（feed-add 消息），成功/失败更新按钮与订阅集合
async function addFeedSubscribe(feedUrl, button = null) {
  const result = await send("feed-add", { url: feedUrl });
  state.subscribedFeedUrls.add(feedUrl);
  // 同步订阅明细缓存：openPodcast/发现页按 url 查 subscriptions，不同步会误判「未订阅」
  if (result?.url && !state.subscriptions.some((entry) => entry.url === result.url)) {
    state.subscriptions.push({ url: result.url, title: result.title || feedUrl });
  }
  if (button) {
    button.textContent = "已订阅";
  } else {
    notify(`已订阅「${result.title || feedUrl}」· ${result.episodeCount ?? 0} 集`);
  }
  return result;
}

// 搜索页：feed-search——粘贴 RSS/节目页/专辑链接直接解析订阅，
// 或输入关键词/Apple ID 走 iTunes 目录搜索。
function renderSearchPage(root) {
  root.innerHTML = `
    <section><div class="route-eyebrow">FIND YOUR NEXT STORY</div>
    <div class="search-bar"><input id="search-input" type="search" value="${esc(state.searchKeyword)}" placeholder="粘贴 RSS 地址 / 小宇宙节目页 / 喜马拉雅专辑链接，或搜节目名、Apple ID" autocomplete="off" /><button id="search-submit" title="解析或搜索">⌕</button></div>
    <div class="search-actions"><button id="search-confirm" type="button" class="primary-button">确定</button><button id="search-clear" type="button" class="secondary-button">清除</button></div>
    <p class="field-hint">支持：RSS feed 地址、小宇宙节目页链接（自动转 RSSHub 镜像）、喜马拉雅专辑链接（官方 .xml）、Apple Podcasts ID（自动反查 feed）。无需登录任何平台。</p>
    <div id="search-results" class="result-list"></div></section>`;
  $("#search-submit").addEventListener("click", performSearch);
  $("#search-confirm").addEventListener("click", performSearch);
  $("#search-clear").addEventListener("click", clearSearchInput);
  $("#search-input").addEventListener("keydown", (event) => { if (event.key === "Enter") performSearch(); });
  renderSearchResults($("#search-results"));
}

async function performSearch() {
  const keyword = $("#search-input").value.trim();
  const holder = $("#search-results");
  if (!keyword) return notify("先输入一个关键词或链接");
  state.searchKeyword = keyword;
  state.searchResults = null;
  state.searchError = "";
  const requestId = ++state.searchRequest;
  renderSearchResults(holder, { loading: true });
  try {
    const result = await send("feed-search", { query: keyword });
    if (requestId !== state.searchRequest) return;
    state.searchResults = result;
  } catch (error) {
    if (requestId !== state.searchRequest) return;
    state.searchError = error.message;
  }
  renderSearchResults(holder);
}

// 「清除」键：清空搜索输入框与结果区，回到初始提示（不跳转、不清除已订阅数据）
function clearSearchInput() {
  const input = $("#search-input");
  if (input) input.value = "";
  state.searchKeyword = "";
  state.searchResults = null;
  state.searchError = "";
  renderSearchResults($("#search-results"));
  input?.focus();
}

function renderSearchResults(holder, { loading = false } = {}) {
  const inputValue = $("#search-input")?.value.trim() || state.searchKeyword;
  if (!state.searchKeyword || inputValue !== state.searchKeyword) {
    holder.innerHTML = `<div class="empty">输入关键词或链接，去找到下一段想听的声音。</div>`;
    return;
  }
  if (loading || state.searchResults === null) {
    holder.innerHTML = `<div class="search-spinner" aria-label="正在解析"><span></span></div>`;
    return;
  }
  if (state.searchError) {
    holder.innerHTML = `<div class="empty">解析失败：${esc(state.searchError)}<br /><button class="mini-button" data-retry-search>重新搜索</button></div>`;
    holder.querySelector("[data-retry-search]")?.addEventListener("click", performSearch);
    return;
  }
  const result = state.searchResults;
  // 链接直接解析成功：给出可订阅的 feed 地址，一键订阅
  if (result.kind === "rss" || result.kind === "rsshub" || result.kind === "ximalaya") {
    holder.innerHTML = `
      <div class="search-resolve-card">
        <p class="field-hint">${esc(result.note || "已解析为 RSS 地址")}</p>
        <code class="feed-url-code">${esc(result.feedUrl)}</code>
        <div class="card-actions">
          <button class="primary-button" data-resolve-subscribe>订阅这个 feed</button>
          <button class="secondary-button" data-resolve-copy>复制地址</button>
        </div>
      </div>`;
    holder.querySelector("[data-resolve-subscribe]")?.addEventListener("click", async (event) => {
      const button = event.currentTarget;
      button.disabled = true;
      try {
        await addFeedSubscribe(result.feedUrl, button);
        button.textContent = "已订阅";
        notify("已加入我的订阅");
      } catch (error) {
        button.disabled = false;
        notify(error.message);
      }
    });
    holder.querySelector("[data-resolve-copy]")?.addEventListener("click", () => copyLink(result.feedUrl, "feed"));
    return;
  }
  // iTunes 搜索结果列表
  const results = Array.isArray(result.results) ? result.results : [];
  if (!results.length) {
    const portals = Array.isArray(result.portals) ? result.portals : [];
    holder.innerHTML = `
      <div class="empty">iTunes 目录没有找到「${esc(state.searchKeyword)}」。
      ${portals.length ? `<div class="portal-list">${portals.map((portal) => `<a class="mini-button" href="${esc(portal.url + encodeURIComponent(state.searchKeyword))}" target="_blank" rel="noreferrer" title="${esc(portal.label)}">${esc(portal.label)} ↗</a>`).join("")}</div>` : ""}
      </div>`;
    return;
  }
  holder.innerHTML = results.map((item, index) => searchResultRow(item, index)).join("");
  bindSearchRows(holder, results);
}

// iTunes 搜索结果行：name/artist/feedUrl/blockedFeed/appleUrl。订阅按钮固定在右上角。
// 小宇宙官方 feed 被拦（blockedFeed）时给「查看节目」反查镜像入口。
function searchResultRow(item, index) {
  const subscribed = state.subscribedFeedUrls.has(item.feedUrl || "") && Boolean(item.feedUrl);
  const blockedNote = item.blockedFeed
    ? '<span class="field-hint">小宇宙官方 feed 受白名单限制，点「查看节目」自动转镜像订阅</span>'
    : "";
  const subscribeButton = item.feedUrl
    ? `<button class="row-action is-subscribe" data-row-action="subscribe" ${subscribed ? "disabled" : ""}>${subscribed ? "已订阅" : "订阅"}</button>`
    : item.blockedFeed && item.appleUrl
      ? `<button class="row-action is-subscribe" data-row-action="resolve-mirror">查看节目</button>`
      : "";
  const actions = `
    ${item.appleUrl ? `<a class="row-action" href="${esc(item.appleUrl)}" target="_blank" rel="noreferrer">Apple 播客 ↗</a>` : ""}
    ${item.note ? `<span class="field-hint">${esc(item.note)}</span>` : ""}`;
  return `<article class="episode-row search-result-row" data-index="${index}">
    <div class="episode-meta"><strong>${esc(item.name || "未命名")}</strong><span>${esc(item.artist || "")}${blockedNote}</span></div>
    <div class="row-actions">${actions}</div>
    ${subscribeButton}
  </article>`;
}

function bindSearchRows(holder, items) {
  $$("[data-row-action=subscribe]", holder).forEach((button) => button.addEventListener("click", async (event) => {
    event.stopPropagation();
    const row = button.closest(".episode-row");
    const item = items[Number(row.dataset.index)];
    if (!item?.feedUrl) return;
    button.disabled = true;
    const original = button.textContent;
    try {
      await addFeedSubscribe(item.feedUrl, button);
      button.textContent = "已订阅";
    } catch (error) {
      button.disabled = false;
      button.textContent = original;
      notify(error.message);
    }
  }));
  // 小宇宙官方 feed 被拦：抓 Apple 播客页反查 pid → 转 RSSHub 镜像 → 直接订阅
  $$("[data-row-action=resolve-mirror]", holder).forEach((button) => button.addEventListener("click", async (event) => {
    event.stopPropagation();
    const row = button.closest(".episode-row");
    const item = items[Number(row.dataset.index)];
    if (!item?.appleUrl) return;
    button.disabled = true;
    const original = button.textContent;
    button.textContent = "解析中…";
    try {
      const { feedUrl } = await send("feed-resolve-mirror", { appleUrl: item.appleUrl });
      await addFeedSubscribe(feedUrl, button);
      button.textContent = "已订阅";
      notify(`已订阅「${item.name || feedUrl}」（镜像）`);
    } catch (error) {
      button.disabled = false;
      button.textContent = original;
      notify(error.message);
    }
  }));
}

// RSS 订阅源化：我的订阅 = 本地 RSS feed 列表（feed-list 消息），
// 顶部加「添加订阅」入口（复用搜索页的 resolve 管线），每张卡片可刷新/退订。
function renderSubscriptionsPage(root) {
  root.innerHTML = `
    <section>
      <div class="section-heading"><h2>我的订阅</h2><div class="heading-actions"><span>YOUR SUBSCRIPTIONS</span><button id="add-subscribe" class="refresh-button" type="button" title="添加 RSS 订阅">＋</button><button id="refresh-all-feeds" class="refresh-button" type="button" title="刷新全部订阅" aria-label="刷新全部订阅">↻</button></div></div>
      <p class="field-hint">订阅与单集数据保存在本地，刷新即拉取最新 RSS。无需登录任何平台。最新订阅排在最下面；左键按住卡片可拖动调整顺序。</p>
      <div id="subscriptions-list" class="feed-grid"><div class="loading">正在读取你的订阅……</div></div>
    </section>`;
  $("#add-subscribe").addEventListener("click", openSubscribeDialog);
  $("#refresh-all-feeds")?.addEventListener("click", (event) => refreshAllFeeds(event.currentTarget));
  loadSubscriptions();
}

// 仅拉订阅列表数据（不碰 DOM）：openPodcast 按需用、init 预热用
async function loadSubscriptionFeeds() {
  const feeds = await send("feed-list");
  state.subscriptions = Array.isArray(feeds) ? feeds : [];
  state.subscribedFeedUrls = new Set(state.subscriptions.map((feed) => feed.url));
  const order = state.settings?.subscriptionOrder || [];
  if (order.length) {
    const rank = new Map(order.map((url, i) => [String(url), i]));
    state.subscriptions.sort((a, b) => (rank.get(String(a.url)) ?? order.length) - (rank.get(String(b.url)) ?? order.length));
  }
  return state.subscriptions;
}

// 刷新全部订阅（我的订阅页 ↻ 按钮）：feed-refresh 不带 url = 刷全部；完成后重载列表
async function refreshAllFeeds(button) {
  if (!button) return;
  button.disabled = true;
  button.classList.add("is-spinning");
  try {
    const result = await send("feed-refresh", {});
    notify(result?.refreshed ? `已刷新 ${result.refreshed}/${result.total} 个订阅` : "暂无更新（或 feed 未变化）");
    await loadSubscriptions();
  } catch (error) {
    notify(error.message);
  } finally {
    button.disabled = false;
    button.classList.remove("is-spinning");
  }
}

async function loadSubscriptions() {
  const holder = $("#subscriptions-list");
  try {
    const subscriptions = await loadSubscriptionFeeds();
    holder.innerHTML = subscriptions.length
      ? subscriptions.map((feed, index) => feedCard(feed, index, { draggable: true })).join("")
      : `<div class="empty">还没有订阅。点右上角 ＋ 粘贴 RSS 地址，或去发现页/搜索页挑一个。</div>`;
    bindFeedCards(holder, subscriptions);
    bindFeedCardDrag(holder, subscriptions);
  } catch (error) {
    holder.innerHTML = `<div class="empty">${esc(error.message)}</div>`;
  }
}

// 订阅卡片：feed 摘要 + 刷新/退订/查看单集。
// draggable：我的订阅页卡片左键按住可拖动重排（bindFeedCardDrag 处理），
// 发现页/搜索页卡片不带此属性，不受影响。
function feedCard(feed, index, { draggable = false } = {}) {
  const image = feed.image || "";
  const episodeCount = Number(feed.episodeCount) || (Array.isArray(feed.episodes) ? feed.episodes.length : 0);
  const refreshed = feed.refreshedAt ? new Date(feed.refreshedAt).toLocaleDateString("zh-CN") : "";
  return `<article class="podcast-card${draggable ? " is-draggable" : ""}" data-index="${index}"${draggable ? ' draggable="true"' : ""}>
    <div class="cover">${image ? `<img src="${esc(image)}" alt="" loading="lazy" />` : ""}</div>
    <div class="card-main">
      <div class="card-copy"><strong title="${esc(feed.title)}">${esc(feed.title)}</strong><span class="field-hint">${esc(feed.author || "")}${episodeCount ? ` · ${episodeCount} 集` : ""}${refreshed ? ` · 刷新于 ${refreshed}` : ""}</span></div>
      <div class="card-actions">
        <button class="mini-button" data-feed-action="open">查看单集</button>
        <button class="mini-button" data-feed-action="refresh">刷新</button>
        <button class="mini-button is-danger" data-feed-action="remove">退订</button>
      </div>
    </div>
  </article>`;
}

function bindFeedCards(holder, feeds) {
  // 卡片整体可点进单集列表（与 .podcast-card 的 cursor:pointer、单集行 browseEpisode 一致）：
  // 点封面/标题/空白 → openFeed；操作按钮自带 stopPropagation，且此处 closest 守卫双保险不重复触发。
  $$(".podcast-card", holder).forEach((card) => card.addEventListener("click", (event) => {
    if (event.target.closest("[data-feed-action]")) return;
    const feed = feeds[Number(card.dataset.index)];
    if (feed?.url) openFeed(feed);
  }));
  $$("[data-feed-action]", holder).forEach((button) => button.addEventListener("click", async (event) => {
    event.stopPropagation();
    const card = button.closest(".podcast-card");
    const feed = feeds[Number(card.dataset.index)];
    if (!feed?.url) return;
    const action = button.dataset.feedAction;
    if (action === "open") return openFeed(feed);
    button.disabled = true;
    try {
      if (action === "refresh") {
        button.textContent = "刷新中…";
        const result = await send("feed-refresh", { url: feed.url });
        const refreshed = result?.refreshed ? 1 : 0;
        notify(refreshed ? "已拉取最新单集" : "暂无更新（或 feed 未变化）");
        await loadSubscriptions();
        return;
      }
      if (action === "remove") {
        if (!confirm(`退订「${feed.title}」？本地单集记录将一并删除。`)) { button.disabled = false; return; }
        await send("feed-remove", { url: feed.url });
        state.subscribedFeedUrls.delete(feed.url);
        state.subscriptions = state.subscriptions.filter((entry) => entry.url !== feed.url);
        notify("已退订");
        await loadSubscriptions();
        return;
      }
    } catch (error) {
      button.disabled = false;
      notify(error.message);
    }
  }));
}

// 订阅卡片拖动重排（我的订阅页）：左键按住卡片拖到目标卡片上松手 →
// 本地重排 state.subscriptions 并整表持久化（set-subscription-order），
// 重排后 loadSubscriptions 重绘。排序持久后 loadSubscriptionFeeds 按
// subscriptionOrder 还原，重启不丢。
function bindFeedCardDrag(holder, feeds) {
  let dragUrl = "";

  const cardOf = (node) => node?.closest?.(".podcast-card.is-draggable");
  const urlAt = (node) => {
    const card = cardOf(node);
    if (!card) return "";
    return feeds[Number(card.dataset.index)]?.url || "";
  };

  $$(".podcast-card.is-draggable", holder).forEach((card) => {
    card.addEventListener("dragstart", (event) => {
      const feed = feeds[Number(card.dataset.index)];
      dragUrl = feed?.url || "";
      card.classList.add("is-dragging");
      if (event.dataTransfer) {
        event.dataTransfer.effectAllowed = "move";
        // 部分浏览器要求 setData 才启动拖拽；内容用 url 即可，drop 端不读它
        try { event.dataTransfer.setData("text/plain", dragUrl); } catch { /* IE 系兼容，忽略 */ }
      }
    });

    card.addEventListener("dragend", () => {
      dragUrl = "";
      card.classList.remove("is-dragging");
      $$(".podcast-card", holder).forEach((c) => c.classList.remove("is-drag-over"));
    });

    card.addEventListener("dragover", (event) => {
      if (!dragUrl) return;
      const targetUrl = urlAt(card);
      if (!targetUrl || targetUrl === dragUrl) return;
      event.preventDefault(); // 允许 drop
      if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
      card.classList.add("is-drag-over");
    });

    card.addEventListener("dragleave", () => card.classList.remove("is-drag-over"));

    card.addEventListener("drop", async (event) => {
      event.preventDefault();
      card.classList.remove("is-drag-over");
      const fromUrl = dragUrl;
      dragUrl = "";
      const toUrl = urlAt(event.target);
      if (!fromUrl || !toUrl || fromUrl === toUrl) return;

      const from = feeds.findIndex((f) => f.url === fromUrl);
      const to = feeds.findIndex((f) => f.url === toUrl);
      if (from < 0 || to < 0) return;

      const next = feeds.slice();
      const [moved] = next.splice(from, 1);
      next.splice(to, 0, moved);

      state.subscriptions = next;
      try {
        const saved = await send("set-subscription-order", { order: next.map((f) => f.url) });
        if (Array.isArray(saved)) state.settings = { ...(state.settings || {}), subscriptionOrder: saved };
        notify("订阅顺序已保存");
      } catch (error) {
        notify(`顺序保存失败：${error.message}`);
      }
      await loadSubscriptions(); // 重绘（顺序已本地生效，持久化失败也保持所见即所得）
    });
  });
}

// 打开订阅的节目页：单集列表来自本地存储（episodes-list）
// targetEid：可选——从单集页返回时传入当前单集 eid，归档页直接定位到该单集所在年份并滚动到其行
function openFeed(feed, targetEid = "") {
  state.episodeView = null;
  state.podcastView = {
    feed,
    episodes: [],
    loading: true,
    error: "",
    year: "",
    targetEid,
    sourceRoute: state.route,
    scrollY: window.scrollY
  };
  $("#route-eyebrow").textContent = "PROGRAM ARCHIVE";
  $("#route-title").textContent = feed.title;
  $("#back-button").hidden = false;
  renderRoute();
  window.scrollTo({ top: 0, behavior: "smooth" });
  send("episodes-list", { url: feed.url }).then((episodes) => {
    if (state.podcastView?.feed !== feed) return;
    state.podcastView.episodes = Array.isArray(episodes) ? episodes : [];
    state.podcastView.loading = false;
    // 年份归档页码初始化：有 targetEid 时定位到该单集所在年份，否则默认最新有单集的年份
    const years = podcastEpisodeYears(state.podcastView.episodes);
    if (state.podcastView.year && !years.includes(state.podcastView.year)) state.podcastView.year = "";
    if (!state.podcastView.year) {
      const target = targetEid ? state.podcastView.episodes.find((ep) => episodeIdOf(ep) === targetEid) : null;
      state.podcastView.year = (target && podcastEpisodeYear(target)) || years[0] || "";
    }
    renderRoute();
    // 定位到目标单集行（年份页内滚动）
    if (targetEid) {
      requestAnimationFrame(() => {
        const row = $$(".podcast-episode-row").find((r) => {
          const idx = Number(r.dataset.index);
          const eps = state.podcastView?.episodes || [];
          return eps[idx] && episodeIdOf(eps[idx]) === targetEid;
        });
        row?.scrollIntoView({ behavior: "smooth", block: "center" });
      });
    }
  }).catch((error) => {
    if (state.podcastView?.feed !== feed) return;
    state.podcastView.loading = false;
    state.podcastView.error = error.message;
    renderRoute();
  });
  // 点击订阅时才在后台刷新该订阅数据（不阻塞首屏）；刷新有更新则重载单集列表
  send("feed-refresh", { url: feed.url }).then((result) => {
    if (state.podcastView?.feed !== feed || !result?.refreshed) return;
    return send("episodes-list", { url: feed.url }).then((episodes) => {
      if (state.podcastView?.feed !== feed) return;
      state.podcastView.episodes = Array.isArray(episodes) ? episodes : [];
      const years = podcastEpisodeYears(state.podcastView.episodes);
      if (state.podcastView.year && !years.includes(state.podcastView.year)) state.podcastView.year = "";
      if (!state.podcastView.year) state.podcastView.year = years[0] || "";
      renderRoute();
    });
  }).catch(() => {});
}

// 节目页数据来自本地订阅的 episodes-list。
// openFeed 承担"从订阅列表打开节目页"；openPodcast 为"从其它入口打开某节目的单集"，
// 它按 feedUrl 找本地订阅，找到就复用 openFeed，找不到则提示先订阅。
async function openPodcast(item) {
  const feedUrl = item?.feedUrl || (item?.type === "FEED" ? item.url : "");
  let feed = state.subscriptions.find((entry) => entry.url === feedUrl);
  if (!feed && feedUrl && !state.subscriptions.length) {
    // 订阅列表还没加载过（如没进过我的订阅页）：按需拉一次再查
    try { feed = (await loadSubscriptionFeeds()).find((entry) => entry.url === feedUrl); } catch { /* 保留下方未订阅提示 */ }
  }
  if (feed) return openFeed(feed);
  const title = titleOf(podcastOf(item));
  if (!feedUrl) return notify(`「${title}」还没有订阅，去搜索页粘它的 RSS 地址`);
  return notify(`「${title}」还没订阅，添加后即可浏览单集`);
}

function closePodcast() {
  if (!state.podcastView) return;
  const { sourceRoute, scrollY } = state.podcastView;
  state.podcastView = null;
  state.route = sourceRoute;
  const [eyebrow, title] = routeMeta[sourceRoute];
  $("#route-eyebrow").textContent = eyebrow;
  $("#route-title").textContent = title;
  $("#back-button").hidden = true;
  renderRoute();
  requestAnimationFrame(() => window.scrollTo({ top: scrollY, behavior: "auto" }));
}

// 离开单集页：有节目页上下文回归档页，否则回来源路由页（恢复滚动位置）。
function leaveEpisodeView(scrollY) {
  state.episodeView = null;
  if (state.podcastView) {
    $("#route-eyebrow").textContent = "PROGRAM ARCHIVE";
    $("#route-title").textContent = titleOf(state.podcastView.feed);
    $("#back-button").hidden = false;
  } else {
    const [eyebrow, title] = routeMeta[state.route];
    $("#route-eyebrow").textContent = eyebrow;
    $("#route-title").textContent = title;
    $("#back-button").hidden = true;
  }
  renderRoute();
  requestAnimationFrame(() => window.scrollTo({ top: scrollY, behavior: "auto" }));
}

function closeEpisode() {
  if (!state.episodeView) return;
  const { scrollY, fromPlayer, episode } = state.episodeView;
  // 播放条进入的单集页：返回键改进该节目归档页（openFeed 自带清 episodeView）。
  // ① feedUrl 直接匹配订阅；② 列表未加载/旧快照无 feedUrl（队列/恢复记录）→
  // 按需拉列表后按单集 ID 反查（episode-locate）；反查失败退回来源路由页。
  if (!state.podcastView && fromPlayer) {
    const feedUrl = episode?.feedUrl || "";
    const feed = state.subscriptions.find((entry) => entry.url === feedUrl);
    if (feed) return openFeed(feed, episodeIdOf(episode));
    const view = state.episodeView;
    const eid = episodeIdOf(episode);
    const byFeedUrl = (feeds) => (feedUrl ? feeds.find((entry) => entry.url === feedUrl) || null : null);
    return (state.subscriptions.length ? Promise.resolve(byFeedUrl(state.subscriptions)) : loadSubscriptionFeeds().then(byFeedUrl))
      .then((target) => target || (eid
        ? send("episode-locate", { eid }).then((result) => result?.feedUrl
            ? loadSubscriptionFeeds().then((feeds) => feeds.find((entry) => entry.url === result.feedUrl) || null)
            : null)
        : null))
      .then((target) => {
        if (state.episodeView !== view) return; // 解析期间用户已另行导航
        if (target) openFeed(target, eid);
        else leaveEpisodeView(scrollY); // 反查失败：退回来源路由页
      })
      .catch(() => {
        if (state.episodeView === view) leaveEpisodeView(scrollY);
      });
  }
  leaveEpisodeView(scrollY);
}

// 小宇宙 App 深链（cosmos://）对 RSS 订阅的任意播客无意义，移除；
// 时间点跳转只保留本地播放（seekToTimestamp）。

function seekToTimestamp(episode, seconds, { scroll = false } = {}) {
  if (!episode) return;
  const target = Math.max(0, Number(seconds) || 0);
  if (scroll && episodeIdOf(state.episodeView?.episode) === episodeIdOf(episode)) {
    document.querySelector(`[data-content-timestamp="${Math.floor(target)}"]`)
      ?.scrollIntoView({ behavior: "smooth", block: "center" });
  }
  return playEpisode(episode, { startAt: target });
}

function renderEpisodeContentBlocks(episode) {
  const content = episodeContentOf(episode);
  const blocks = XYZEpisodeContent.parseContent(content);
  if (!blocks.length) return `<div class="empty">这期暂时没有 Show Notes 正文。</div>`;
  let listOpen = false;
  const output = [];
  const closeList = () => {
    if (listOpen) output.push("</ul>");
    listOpen = false;
  };

  blocks.forEach((block) => {
    if (block.type !== "bullet") closeList();
    if (block.type === "heading") {
      output.push(`<h2>${esc(block.text)}</h2>`);
    } else if (block.type === "timestamp") {
      output.push(`<div class="episode-timestamp-row" data-content-timestamp="${block.seconds}">
        <button class="timestamp-button" type="button" data-seek-seconds="${block.seconds}" title="跳转到 ${esc(block.label)}">${esc(block.label)}</button>
        <p>${esc(block.text || "从这里继续收听")}</p>
      </div>`);
    } else if (block.type === "bullet") {
      if (!listOpen) {
        output.push('<ul class="episode-content-list">');
        listOpen = true;
      }
      output.push(`<li>${esc(block.text)}</li>`);
    } else {
      output.push(`<p>${esc(block.text)}</p>`);
    }
  });
  closeList();
  return output.join("");
}

function renderEpisodePage(root) {
  const { episode, loading, error } = state.episodeView;
  const image = imageOf(episode);
  const podcastTitle = episode?.podcast?.title || episode?.podcast?.name || "播客节目";
  const published = episode?.pubDate || episode?.publishedAt || episode?.createdAt || "";
  const publishedText = published ? new Date(published).toLocaleString("zh-CN", { dateStyle: "medium" }) : "";
  const sourceUrl = episodeLinkOf(episode);
  const timeline = XYZEpisodeContent.extractTimeline(episodeContentOf(episode));
  const duration = durationOf(episode);
  root.innerHTML = `
    <article class="episode-content-page">
      <header class="episode-content-hero">
        <div class="episode-content-cover">${image ? `<img src="${esc(image)}" alt="${esc(titleOf(episode))}" />` : "<span>◌</span>"}</div>
        <div class="episode-content-heading">
          <div class="route-eyebrow">SHOW NOTES</div>
          <h1>${esc(titleOf(episode))}</h1>
          <button class="episode-podcast-link" type="button" data-open-current-podcast>${esc(podcastTitle)}</button>
          <div class="episode-facts">
            ${duration ? `<span>${esc(formatTime(duration))}</span>` : ""}
            ${publishedText ? `<span>${esc(publishedText)}</span>` : ""}
            ${sourceUrl ? `<a href="${esc(sourceUrl)}" target="_blank" rel="noreferrer">真实单集链接 ↗</a>` : ""}
          </div>
          <div class="episode-content-actions">
            <button class="primary-button" type="button" data-toggle-current-play>${isPlaying(episode) ? "暂停" : "播放"}</button>
            <button class="secondary-button" type="button" data-copy-current-link>复制单集链接</button>
            <button class="secondary-button" type="button" data-queue-current-view>加入队列</button>
          </div>
        </div>
      </header>
      ${timeline.length ? `<section class="episode-chapter-strip" aria-label="本期时间轴">
        ${timeline.map((item) => `<button type="button" data-seek-seconds="${item.seconds}"><strong>${esc(item.label)}</strong><span>${esc(item.text || "继续收听")}</span></button>`).join("")}
      </section>` : ""}
      <section class="episode-show-notes">
        <div class="section-heading"><h2>本期内容</h2><span>${timeline.length ? `${timeline.length} TIMESTAMPS` : "SHOW NOTES"}</span></div>
        <div class="episode-content-body">${loading ? '<p class="loading">正在载入单集详情……</p>' : ""}
          ${error ? `<p class="empty">${esc(error)}</p>` : ""}${renderEpisodeContentBlocks(episode)}</div>
      </section>
    </article>`;
  $$("[data-seek-seconds]", root).forEach((button) => button.addEventListener("click", () => seekToTimestamp(episode, button.dataset.seekSeconds)));
  $("[data-open-current-podcast]", root)?.addEventListener("click", () => openPodcast(episode));
  $(".episode-content-cover", root)?.addEventListener("click", () => openPodcast(episode));
  $("[data-toggle-current-play]", root)?.addEventListener("click", () => togglePlayback(episode));
  $("[data-copy-current-link]", root)?.addEventListener("click", () => copyEpisodeLink(episode));
  $("[data-queue-current-view]", root)?.addEventListener("click", () => addToQueue(episode));
}

// RSS 订阅源化：节目页 = 本地订阅 feed 的详情 + 本地单集列表（openFeed 已拉好 episodes）。
// 分页机制砍掉——本地存储的单集一次渲染（RSS feed 本身只含最近若干集，无分页必要）。
function renderPodcastPage(root) {
  const view = state.podcastView;
  const feed = view.feed;
  const image = feed.image || "";
  const author = feed.author || "";
  const description = feed.description || "暂无节目简介。";
  const subscribed = state.subscribedFeedUrls.has(feed.url);
  root.innerHTML = `
    <section class="podcast-detail">
      <header class="podcast-detail-hero">
        <div class="podcast-detail-cover">${image ? `<img src="${esc(image)}" alt="${esc(feed.title)}" />` : "<span>◌</span>"}</div>
        <div class="podcast-detail-copy">
          <div class="route-eyebrow">PODCAST ARCHIVE</div>
          <h1>${esc(feed.title)}</h1>
          <p class="podcast-detail-author">${esc(author)}</p>
          <p class="podcast-detail-description">${esc(description)}</p>
          <div class="podcast-detail-actions">
            <button id="detail-copy-podcast" class="secondary-button" type="button">复制 feed 地址</button>
            <button id="detail-refresh-feed" class="secondary-button" type="button">刷新单集</button>
          </div>
        </div>
      </header>
      <div class="section-heading"><h2>全部单集</h2><div class="heading-actions" id="podcast-year-nav"></div></div>
      <div id="podcast-episodes" class="result-list"></div>
    </section>`;
  $("#detail-copy-podcast").addEventListener("click", () => copyLink(feed.url, "feed"));
  $("#detail-refresh-feed").addEventListener("click", async (event) => {
    const button = event.currentTarget;
    button.disabled = true;
    try {
      await send("feed-refresh", { url: feed.url });
      const episodes = await send("episodes-list", { url: feed.url });
      if (state.podcastView !== view) return;
      view.episodes = Array.isArray(episodes) ? episodes : [];
      // 刷新后数据可能变：当前年份不在组内则重置，为空则取最新年份
      const years = podcastEpisodeYears(view.episodes);
      if (view.year && !years.includes(view.year)) view.year = "";
      view.year ||= years[0] || "";
      renderPodcastPage(root);
      notify("已刷新单集列表");
    } catch (error) {
      notify(error.message);
    } finally {
      button.disabled = false;
    }
  });
  if (view.loading) {
    $("#podcast-episodes").innerHTML = '<div class="loading">正在读取本地单集……</div>';
  } else if (view.error) {
    $("#podcast-episodes").innerHTML = `<div class="empty">${esc(view.error)}</div>`;
  } else {
    renderPodcastEpisodes($("#podcast-episodes"), view);
  }
}

function renderPodcastEpisodes(holder, view) {
  // 按发布年份归档：年份组降序，每页一个年份；view.year 为当前页（缺省=最新有单集的年份）。
  // 三格年份导航：◀ ｜ 前一年 ｜ 再前一年 ｜ ▶——最左页 ◀ 禁用、最右页 ▶ 禁用，每页恒显三个年份。
  const episodes = Array.isArray(view.episodes) ? view.episodes : [];
  const groups = new Map();
  for (const episode of episodes) {
    const year = podcastEpisodeYear(episode);
    if (!groups.has(year)) groups.set(year, []);
    groups.get(year).push(episode);
  }
  const years = [...groups.keys()].filter(Boolean).sort().reverse();
  const unknown = groups.get("") || [];
  const pos = years.indexOf(String(view.year || ""));
  const cur = pos === -1 ? 0 : pos;
  // 三格导航：左邻一年(pos-1) ｜ 当前年 ｜ 右邻两年(pos+1，即"再前一年")。
  // 越界（无更新/更早年）时对应格显示占位 — 并禁用；▶ 是否可用取决于更早年(pos+1)是否存在。
  const newerYear = cur > 0 ? years[cur - 1] : null;
  const olderYear = years[cur + 1] || null;
  const pageEpisodes = view.year ? (groups.get(view.year) || []) : unknown;
  const nav = $("#podcast-year-nav");
  if (nav) {
    nav.innerHTML = years.length
      ? `<button id="podcast-year-prev" class="refresh-button" type="button" title="后一年" aria-label="后一年"${newerYear ? "" : " disabled"}>◀</button>`
        + `<button class="year-button" type="button" data-year-offset="-1"${newerYear ? "" : " disabled"}>${newerYear || "—"}</button>`
        + `<button class="year-button is-current" type="button" data-year-offset="0">${view.year || "无年份"}</button>`
        + `<button class="year-button" type="button" data-year-offset="-2"${olderYear ? "" : " disabled"}>${olderYear || "—"}</button>`
        + `<button id="podcast-year-next" class="refresh-button" type="button" title="前一年" aria-label="前一年"${olderYear ? "" : " disabled"}>▶</button>`
      : '<span>EPISODE ARCHIVE · 本地</span>';
    $("#podcast-year-prev")?.addEventListener("click", () => shiftPodcastYear(view, -1));
    $("#podcast-year-next")?.addEventListener("click", () => shiftPodcastYear(view, 1));
    nav.querySelectorAll(".year-button").forEach((button) => button.addEventListener("click", () => {
      if (button.disabled) return;
      shiftPodcastYear(view, Number(button.dataset.yearOffset));
    }));
  }
  holder.innerHTML = pageEpisodes.length
    ? pageEpisodes.map((episode, index) => podcastEpisodeRow(episode, index)).join("")
    : `<div class="empty">${episodes.length ? `「${esc(view.year || "无年份")}」没有单集。` : "这个订阅暂时没有单集。点「刷新单集」拉取最新 RSS。"}</div>`;
  bindPodcastEpisodeRows(holder, pageEpisodes);
}

// 年份翻页：offset 为相对当前页的年份组位移（-1=后一年，+1=前一年）；夹在组范围内。
// 当前页不在年份组内（如 pubDate 与 ISO 日期混用导致渲染兜底到组首）时，从最新年份起翻。
function shiftPodcastYear(view, offset) {
  const ordered = podcastEpisodeYears(view.episodes);
  const idx = ordered.indexOf(String(view.year));
  const next = ordered[(idx === -1 ? 0 : idx) + offset];
  if (!next || next === view.year) return;
  view.year = next;
  renderRoute();
}

// 单集发布年份（字符串，解析不出为 ""）：pubDate/publishedAt/createdAt 任一可解析即归入。
// 必须真解析而非正则取前 4 位——pubDate 是 RFC822（"Mon, 01 Dec 2025 …" 以星期开头），正则 ^\d{4} 会漏。
function podcastEpisodeYear(episode) {
  const published = episode?.pubDate || episode?.publishedAt || episode?.createdAt || "";
  const parsed = new Date(published);
  return Number.isNaN(parsed.getTime()) ? "" : String(parsed.getUTCFullYear());
}

// 单集发布年份组（降序去重）：解析不出年份的单集不参与翻页。
function podcastEpisodeYears(episodes) {
  const years = new Set((Array.isArray(episodes) ? episodes : [])
    .map((episode) => podcastEpisodeYear(episode))
    .filter(Boolean));
  return [...years].sort().reverse();
}

function podcastEpisodeRow(episode, index) {
  const published = episode?.pubDate || episode?.publishedAt || episode?.createdAt || "";
  const publishedText = published ? new Date(published).toLocaleDateString("zh-CN") : "节目单集";
  const secondaryActions = [
    `<button data-episode-action="download" role="menuitem">下载音频</button>`,
    `<button data-episode-action="transcribe" role="menuitem">${transcriptActionLabel()}</button>`,
    queueActions(episode, "data-episode-action"),
    `<button data-episode-action="copy-episode" role="menuitem">复制单集链接</button>`,
    `<button data-episode-action="copy-podcast" role="menuitem">复制节目链接</button>`
  ].join("");
  return `<article class="episode-row podcast-episode-row" data-index="${index}">
    <div class="episode-thumb">${imageOf(episode) ? `<img src="${esc(imageOf(episode))}" alt="" />` : ""}</div>
    <div class="episode-meta"><strong>${esc(titleOf(episode))}</strong><span>${esc(publishedText)}</span></div>
    <div class="row-actions">
      <button class="row-action" data-episode-action="play">播放</button>
      <button class="row-action" data-episode-action="queue">添加队列</button>
      ${summaryActionButton(episode, "row-action is-primary", 'data-episode-action="summarize"')}
      ${moreActions(secondaryActions, "action-menu-row")}
    </div>
  </article>`;
}

function bindPodcastEpisodeRows(holder, episodes) {
  $$(".podcast-episode-row", holder).forEach((row) => row.addEventListener("click", (event) => {
    const episode = episodes[Number(row.dataset.index)];
    const control = event.target.closest("button, summary");
    if (!control) return browseEpisode(episode);
    if (control.tagName === "SUMMARY") return;
    const action = control.dataset.episodeAction;
    closeActionMenu(control);
    if (action === "play") playEpisode(episode);
    if (action === "queue" || action === "queue-next") addToQueue(episode, action === "queue-next");
    if (action === "summarize") summarizeEpisode(episode, control).catch((error) => notify(error.message));
    if (action === "copy-episode") copyEpisodeLink(episode);
    if (action === "copy-podcast") copyPodcastLink(episode);
    if (action === "download") downloadEpisodeAudio(episode);
    if (action === "transcribe") exportEpisodeTranscript(episode, control);
  }));
}

// ── 本地收听状态（进度/历史全本地，不上报任何平台） ──────
// 借鉴 AntennaPod：历史不是独立表——episode 上 playedAt 单字段，
// 加历史=置时间戳，查询=filter(e => e.playedAt)，排序/删除天然一致。

const PLAYED_AT_PREFIX = "xyzPlayedAt:";

function markEpisodePlayedLocal(item) {
  const eid = episodeIdOf(item);
  if (!eid) return;
  recordListenHistory(item); // 独立历史表（超 30 条截断）
  const key = PLAYED_AT_PREFIX + eid;
  if (readPlaybackValue(key, null)) return; // 已有完成记录，不重复写
  writePlaybackValue(key, new Date().toISOString());
  state.playedAt.set(eid, new Date().toISOString());
}

// 累计收听计时（timeupdate 驱动）：当前单集累计听满 HISTORY_MIN_SECONDS 秒
// 才计入历史表/playedAt；换集、seek 重置。已在表中的单集也重新计时，
// 满 30 秒刷新时间戳并置顶（不重复追加条目）。
// 播放进入最后 HISTORY_TAIL_SECONDS（3 分钟）：不再算「继续收听」——
// 已有记录移除、也不再计入；seek 回中段后恢复累计计时。
function resetListenTimer() {
  state.listenedSeconds = 0;
  state.listenedEid = "";
}

// 距单集结尾不足 3 分钟（时长未知/为 0 时不算，metadata 未加载不干扰正常记录）
function isNearEpisodeEnd(audio) {
  return Number.isFinite(audio.duration) && audio.duration > 0
    && audio.duration - audio.currentTime <= HISTORY_TAIL_SECONDS;
}

function noteListenProgress(audio) {
  if (!state.current || !audio.src || audio.currentSrc !== audio.src || audio.paused || audio.ended) return;
  const eid = episodeIdOf(state.current);
  if (!eid) return;
  if (isNearEpisodeEnd(audio)) {
    dropListenEntry(eid); // 末 3 分钟：移出继续收听表；此后 timeupdate 不再累计
    return;
  }
  if (state.listenedEid !== eid) {
    state.listenedEid = eid;
    state.listenedSeconds = 0;
  }
  state.listenedSeconds += 0.25; // timeupdate 约 4Hz；用增量累计，天然容忍暂停与 seek
  if (state.listenedSeconds >= HISTORY_MIN_SECONDS) {
    markEpisodePlayedLocal(state.current); // 满 30 秒才标记：入历史表（已存在则置顶）+ playedAt
    resetListenTimer();
  }
}

// ── 收听历史表（独立记录，默认最近 30 条）─────────────────────────────
// 借鉴 AntennaPod：开播即记一条（含单集快照），不是只靠 playedAt 反查订阅——
// 退订/换订阅后历史仍在；超上限自动截断。存储键 xyzListenHistory（JSON 数组）。

function loadListenHistory() {
  const list = readPlaybackValue(HISTORY_KEY, []);
  state.listenHistory = Array.isArray(list)
    ? list.filter((entry) => entry && typeof entry.eid === "string" && entry.eid)
    : [];
}

function recordListenHistory(item) {
  const eid = episodeIdOf(item);
  if (!eid) return;
  const existingIndex = state.listenHistory.findIndex((entry) => entry.eid === eid);
  // 已有记录：只刷新时间戳并置顶，不重复追加
  if (existingIndex !== -1) state.listenHistory.splice(existingIndex, 1);
  state.listenHistory.unshift(historySnapshotOf(item));
  if (state.listenHistory.length > HISTORY_LIMIT) state.listenHistory.length = HISTORY_LIMIT;
  writePlaybackValue(HISTORY_KEY, state.listenHistory);
}

// 按 eid 移除单条收听记录：状态与存储同步移除并重渲染。
// 两个调用方：继续收听页「删除」按钮、播放进入末 3 分钟自动移出（noteListenProgress）。
function dropListenEntry(eid) {
  const index = state.listenHistory.findIndex((entry) => entry.eid === eid);
  if (index === -1) return;
  state.listenHistory.splice(index, 1);
  writePlaybackValue(HISTORY_KEY, state.listenHistory);
  renderHistoryList();
}

function removeListenEntry(entry) {
  dropListenEntry(entry?.eid);
}

// 历史表条目：eid + 单集/节目快照 + 收听时间（退订后仍可展示与跳转）。
// 字段刻意贴近 feed episode 形，playEpisode/browseEpisode 原样可吃（media.source.url 分支）。
function historySnapshotOf(item) {
  const podcast = podcastOf(item);
  return {
    type: "EPISODE",
    eid: episodeIdOf(item),
    title: titleOf(item),
    podcastTitle: podcast?.title || "",
    feedUrl: item?.feedUrl || "",
    description: item?.description || "", // Show Notes 正文：进度条时间轴锚点、单集页章节解析依赖（退订后历史仍可展示）
    image: imageOf(item),
    link: episodeLinkOf(item),
    duration: durationOf(item),
    media: audioOf(item) ? { source: { url: audioOf(item) } } : null,
    playedAt: new Date().toISOString()
  };
}

// 启动时扫 localStorage 回填 playedAt 索引（历史页/播放标记去重依赖它）
function loadPlayedAtIndex() {
  try {
    for (let index = 0; index < localStorage.length; index += 1) {
      const key = localStorage.key(index);
      if (!key?.startsWith(PLAYED_AT_PREFIX)) continue;
      const eid = key.slice(PLAYED_AT_PREFIX.length);
      const value = readPlaybackValue(key, null);
      if (eid && value) state.playedAt.set(eid, String(value));
    }
  } catch {
    // 存储不可用时历史页降级为空，不影响播放
  }
}

// ── 继续收听（本地收听历史表，默认最近 30 条）──────────────────────────
// 历史 = 独立记录表 xyzListenHistory（开播即记一条，带单集快照，退订不丢）。
// 记录即历史，默认保留最近 HISTORY_LIMIT 条。

function historyRowHtml(entry, index) {
  const playedAtText = entry.playedAt ? new Date(entry.playedAt).toLocaleDateString("zh-CN") : "";
  const meta = [entry.podcastTitle, playedAtText].filter(Boolean).join("  ");
  return `<article class="episode-row history-row" data-index="${index}">
    <div class="episode-thumb">${entry.image ? `<img src="${esc(entry.image)}" alt="" />` : ""}</div>
    <div class="episode-meta"><strong>${esc(entry.title || "未命名节目")}</strong><span>${esc(meta || "单集")}</span></div>
    <div class="row-actions">
      <button class="row-action" data-history-action="play">播放</button>
      <button class="row-action" data-history-action="view-podcast">查看节目</button>
      <button class="row-action is-danger" data-history-action="remove">删除</button>
    </div>
  </article>`;
}

function renderHistoryList() {
  const holder = $("#history-list");
  if (!holder) return;
  const items = state.listenHistory;
  if (!items.length) {
    holder.innerHTML = '<div class="empty">还没有收听记录。听点什么吧。</div>';
    return;
  }
  holder.innerHTML = items.map(historyRowHtml).join("");
  $$(".history-row", holder).forEach((row) => row.addEventListener("click", (event) => {
    const entry = state.listenHistory[Number(row.dataset.index)];
    if (!entry) return;
    const control = event.target.closest("button");
    if (!control) return browseEpisode(entry);
    if (control.dataset.historyAction === "play") playEpisode(entry);
    if (control.dataset.historyAction === "view-podcast") openPodcast(entry);
    if (control.dataset.historyAction === "remove") removeListenEntry(entry);
  }));
}

function renderHistoryPage(root) {
  loadListenHistory(); // 从本地存储回填历史表（开播即记，默认最近 30 条）
  root.innerHTML = `
    <section>
      <div class="section-heading"><h2>继续收听</h2><span>KEEP LISTENING · 最近 ${HISTORY_LIMIT} 条</span></div>
      <div id="history-list" class="result-list"></div>
    </section>`;
  renderHistoryList();
}

function renderSettingsPage(root) {
  const settings = state.settings || {};
  const activeSettingsTab = state.settingsTab || "files";
  const panelHidden = (id) => activeSettingsTab === id ? "" : "hidden";
  const audioPath = String(settings.audioDownloadPath || "");
  const transcriptPath = String(settings.transcriptDownloadPath || "");
  const summaryPath = String(settings.summaryDownloadPath || "");
  state.summaryPromptDrafts = (settings.summaryPromptVersions || []).map((prompt) => ({ ...prompt }));
  const summaryProviderOptions = SUMMARY_PROVIDERS.map(
    (provider) => `<option value="${provider.id}">${provider.label}</option>`
  ).join("");
  const summaryProviderPanels = SUMMARY_PROVIDERS.map((provider) => {
    const config = settings.summaryProviders?.[provider.id] || {};
    return `<div class="provider-settings" data-summary-provider-settings="${provider.id}">
      <label>${provider.label} API Key
        <div class="credential-row"><input id="summary-${provider.id}-api-key" type="password" placeholder="已保存则留空；输入新值会覆盖" autocomplete="new-password" /><button class="mini-button" type="button" data-clear-summary-key="${provider.keyField}">清除</button></div>
      </label>
      <label>API Base URL 或完整地址<input id="summary-${provider.id}-endpoint" type="url" value="${esc(config.endpoint || "")}" /></label>
      <label>模型<input id="summary-${provider.id}-model" type="text" value="${esc(config.model || "")}" /></label>
    </div>`;
  }).join("");
  root.innerHTML = `
    <section class="settings-page">
      <div class="section-heading"><h2>设置</h2><span>PREFERENCES</span></div>
      <nav class="settings-tabs" role="tablist" aria-label="设置分类">
        <button type="button" role="tab" aria-selected="${activeSettingsTab === "files"}" data-settings-tab="files" class="${activeSettingsTab === "files" ? "is-active" : ""}">文件设置</button>
        <button type="button" role="tab" aria-selected="${activeSettingsTab === "asr"}" data-settings-tab="asr" class="${activeSettingsTab === "asr" ? "is-active" : ""}">文字稿与 ASR</button>
        <button type="button" role="tab" aria-selected="${activeSettingsTab === "summary"}" data-settings-tab="summary" class="${activeSettingsTab === "summary" ? "is-active" : ""}">AI 总结</button>
        <button type="button" role="tab" aria-selected="${activeSettingsTab === "backup"}" data-settings-tab="backup" class="${activeSettingsTab === "backup" ? "is-active" : ""}">设置</button>
        <button id="reset-settings-button" type="button" class="settings-reset">恢复默认</button>
      </nav>
      <form id="settings-form" class="settings-form">
        <section class="settings-section settings-panel" data-settings-panel="files" ${panelHidden("files")}>
          <div class="settings-section-heading"><div><h3>文件设置</h3></div><p>配置音频、文字稿、总结稿的保存目录。</p></div>
          <label>音频保存目录
            <div class="path-input-row"><input id="audio-download-path" type="text" value="${esc(audioPath)}" placeholder="留空使用浏览器默认下载目录/PodDesk音频" autocomplete="off" /><button type="button" class="secondary-button" data-choose-directory="audio-download-path">选择目录</button></div>
          </label>
          <p class="field-hint">实际位置：<code id="audio-path-preview"></code>。支持输入系统绝对路径或使用"选择目录"。</p>
          <label>文字稿保存目录
            <div class="path-input-row"><input id="transcript-download-path" type="text" value="${esc(transcriptPath)}" placeholder="留空使用浏览器默认下载目录/PodDesk转写稿" autocomplete="off" /><button type="button" class="secondary-button" data-choose-directory="transcript-download-path">选择目录</button></div>
          </label>
          <p class="field-hint">实际位置：<code id="transcript-path-preview"></code>。</p>
          <label>AI 总结稿保存目录
            <div class="path-input-row"><input id="summary-download-path" type="text" value="${esc(summaryPath)}" placeholder="留空使用文字稿保存目录" autocomplete="off" /><button type="button" class="secondary-button" data-choose-directory="summary-download-path">选择目录</button></div>
          </label>
          <p class="field-hint">实际位置：<code id="summary-path-preview"></code>。三个目录可分别配置。</p>
          <label class="checkbox-row"><input id="download-save-as" type="checkbox" ${settings.downloadSaveAs ? "checked" : ""} /><span>使用浏览器默认目录时，每次下载询问保存位置</span></label>
        </section>
        <section class="settings-section settings-panel" data-settings-panel="asr" ${panelHidden("asr")}>
          <div class="settings-section-heading"><div><h3>文字稿与 ASR</h3></div><p>文字稿统一走 ASR 转写。</p></div>
          <div id="asr-settings-wrap">
          <label>ASR 服务<select id="asr-provider"><option value="local_qwen">本地 Qwen3-ASR</option><option value="qwen">Qwen API</option><option value="doubao">豆包 API</option></select></label>
          <div class="provider-settings" data-asr-provider-settings="local_qwen">
            <label>本地模型<select id="local-qwen-model"><option value="Qwen/Qwen3-ASR-0.6B">Qwen3-ASR 0.6B（推荐，约 1.2GB 内存）</option><option value="Qwen/Qwen3-ASR-1.7B">Qwen3-ASR 1.7B（高精度，约 3.4GB 内存）</option></select></label>
            <div id="local-qwen-status" class="provider-status"></div>
            <div class="setup-steps">
              <div><strong>1. 安装本地运行时</strong><span>在系统终端执行下方安装命令。</span></div>
              <div><strong>2. 安装 0.6B 运行时</strong><span>推荐 Apple Silicon Mac 新用户使用，约需 1.2GB 运行内存。</span></div>
              <div><strong>3. 首次下载模型</strong><span>第一次转写会下载模型；后续直接复用缓存。</span></div>
              <div><strong>4. 按任务释放内存</strong><span>每次转写结束后 Worker 自动退出，不常驻后台。</span></div>
            </div>
            <div class="install-command-row"><code id="local-qwen-install-command">./install_local_asr.sh</code><button id="copy-local-asr-command" class="mini-button" type="button">复制安装命令</button></div>
            <p class="field-hint">Windows 暂不支持 MLX 本地模型，将自动引导使用 Qwen API 或豆包 API。</p>
          </div>
          <div class="provider-settings" data-asr-provider-settings="qwen">
            <label>Qwen API Key<input id="qwen-api-key" type="password" placeholder="已保存则留空；输入新值会覆盖" autocomplete="new-password" /></label>
            <label>API Base URL 或完整地址<input id="qwen-asr-endpoint" type="url" value="${esc(settings.qwenAsrEndpoint || "")}" placeholder="https://dashscope.aliyuncs.com/api/v1" /></label>
            <label>模型<input id="qwen-asr-model" type="text" list="qwen-asr-model-options" value="${esc(settings.qwenAsrModel || "qwen-audio-3.0-asr-flash-filetrans")}" /></label>
            <datalist id="qwen-asr-model-options">
              <option value="qwen-audio-3.0-asr-flash-filetrans"></option>
              <option value="fun-asr"></option>
              <option value="fun-asr-flash-2026-06-15"></option>
              <option value="qwen3-asr-flash-filetrans"></option>
              <option value="qwen3-asr-flash"></option>
            </datalist>
            <p class="field-hint">程序会按模型自动选择异步文件转写、DashScope 同步或 OpenAI-compatible 路径。长播客推荐 <code>qwen-audio-3.0-asr-flash-filetrans</code>；Fun-ASR-Flash 单次最多 5 分钟。</p>
          </div>
          <div class="provider-settings" data-asr-provider-settings="doubao">
            <label>豆包 API Key<input id="doubao-api-key" type="password" placeholder="已保存则留空；输入新值会覆盖" autocomplete="new-password" /></label>
            <label>接口地址<input id="doubao-asr-endpoint" type="url" value="${esc(settings.doubaoAsrEndpoint || "")}" /></label>
            <label>Resource ID<input id="doubao-asr-resource-id" type="text" value="${esc(settings.doubaoAsrResourceId || "volc.bigasr.auc_turbo")}" /></label>
          </div>
          <div id="asr-provider-status" class="provider-status"></div>
          <p class="field-hint">转写稿优先保留模型返回的完整标点；模型未返回标点时，会依据语音片段停顿补充基础逗号和句号。</p>
          <p class="field-hint">API Key 保存在系统安全凭据存储（macOS Keychain / Windows DPAPI），扩展不会回显完整密钥。转写会将音频 URL 或音频内容发送至所选服务。</p>
          </div>
        </section>
        <section class="settings-section settings-panel summary-settings-section" data-settings-panel="summary" ${panelHidden("summary")}>
          <div class="settings-section-heading"><div><h3>AI 总结</h3></div><p>配置模型与 Prompt。</p></div>
          <label>总结服务<select id="summary-provider">${summaryProviderOptions}</select></label>
          ${summaryProviderPanels}
          <div id="summary-provider-status" class="provider-status"></div>
          <div class="summary-run-row">
            <button id="choose-summary-transcript" class="secondary-button" type="button">选择已有转写稿并总结</button>
            <span id="summary-action-status" class="field-hint">长转写稿会自动分段汇总。</span>
          </div>
          <div class="prompt-manager">
            <div class="prompt-manager-heading">
              <div><div class="route-eyebrow">PROMPT VERSIONS</div><strong>总结 Prompt 版本</strong></div>
              <span id="active-prompt-badge" class="prompt-badge"></span>
            </div>
            <label>选择版本<select id="summary-prompt-select"></select></label>
            <div class="prompt-meta-grid">
              <label>名称<input id="summary-prompt-name" type="text" maxlength="80" /></label>
              <label>版本<input id="summary-prompt-version" type="text" maxlength="32" /></label>
            </div>
            <label>Prompt<textarea id="summary-prompt-content" rows="18" maxlength="20000"></textarea></label>
            <div class="prompt-actions">
              <button id="clone-summary-prompt" class="secondary-button" type="button">复制为新版本</button>
              <button id="activate-summary-prompt" class="mini-button" type="button">设为当前</button>
              <button id="delete-summary-prompt" class="mini-button is-danger" type="button">删除版本</button>
            </div>
            <p class="field-hint">内置版本只读；自定义版本保存在 Chrome 本地存储。支持占位符 <code>{{title}}</code>。</p>
          </div>
        </section>
        <section class="settings-section settings-panel backup-settings-section" data-settings-panel="backup" ${panelHidden("backup")}>
          <div class="settings-section-heading"><div><h3>备份设置</h3></div><p>把订阅、设置、收听历史、拉黑名单、播放队列等保存为 JSON 文件；恢复时覆盖当前数据。</p></div>
          <div class="summary-run-row">
            <button id="backup-save-button" class="primary-button" type="button">保存设置</button>
            <button id="backup-restore-button" class="secondary-button" type="button">恢复设置</button>
          </div>
          <p class="field-hint" id="backup-status">备份目录默认当前用户文档目录下的 PodDesk，保存时可自选目录。API Key 不含在备份内（仍存系统安全凭据存储）。</p>
        </section>
        <button class="primary-button settings-save" type="submit">保存设置</button>
      </form>
    </section>`;
  $$("[data-settings-tab]").forEach((button) => button.addEventListener("click", () => {
    state.settingsTab = button.dataset.settingsTab;
    $$("[data-settings-tab]").forEach((item) => {
      const active = item === button;
      item.classList.toggle("is-active", active);
      item.setAttribute("aria-selected", String(active));
    });
    $$("[data-settings-panel]").forEach((panel) => {
      panel.hidden = panel.dataset.settingsPanel !== state.settingsTab;
    });
  }));
  $("#asr-provider").value = settings.asrProvider || "qwen";
  $("#local-qwen-model").value = settings.localQwenModel || "Qwen/Qwen3-ASR-0.6B";
  const renderLocalQwenStatus = async () => {
    const localNode = $("#local-qwen-status");
    if (!localNode) return;
    const status = await ensureNativeHost().catch(() => null);
    if (!status) return;
    const model = $("#local-qwen-model").value;
    const cached = Boolean(status.localQwen?.cachedModels?.[model]);
    const supported = status.localQwen?.supported !== false;
    localNode.classList.toggle("is-ready", status.localQwen?.available);
    localNode.textContent = !supported
      ? status.localQwen?.reason || "当前系统不支持本地 Qwen3-ASR"
      : status.localQwen?.available
      ? `本地运行时已安装 · 当前模型${cached ? "已缓存" : "将在首次使用时下载"}`
      : "本地运行时未安装，请执行 ./install_local_asr.sh";
  };
  $("#local-qwen-model").addEventListener("change", renderLocalQwenStatus);
  const updateAsrProviderSettings = () => {
    $$("[data-asr-provider-settings]").forEach((node) => {
      node.hidden = node.dataset.asrProviderSettings !== $("#asr-provider").value;
    });
  };
  updateAsrProviderSettings();
  $("#asr-provider").addEventListener("change", updateAsrProviderSettings);
  $("#summary-provider").value = settings.summaryProvider || "qwen";
  const updateSummaryProviderSettings = () => {
    $$("[data-summary-provider-settings]").forEach((node) => {
      node.hidden = node.dataset.summaryProviderSettings !== $("#summary-provider").value;
    });
  };
  updateSummaryProviderSettings();
  $("#summary-provider").addEventListener("change", updateSummaryProviderSettings);
  initializeSummaryPromptManager(settings.activeSummaryPromptId);
  const updatePreview = () => {
    const audioValue = $("#audio-download-path").value.trim();
    const transcriptValue = $("#transcript-download-path").value.trim();
    const summaryValue = $("#summary-download-path").value.trim();
    $("#audio-path-preview").textContent = audioValue || "浏览器默认下载目录/PodDesk音频";
    $("#transcript-path-preview").textContent = transcriptValue || "浏览器默认下载目录/PodDesk转写稿";
    $("#summary-path-preview").textContent = summaryValue || transcriptValue || "浏览器默认下载目录/PodDesk转写稿";
    $("#download-save-as").disabled = Boolean(audioValue);
  };
  updatePreview();
  $("#audio-download-path").addEventListener("input", updatePreview);
  $("#transcript-download-path").addEventListener("input", updatePreview);
  $("#summary-download-path").addEventListener("input", updatePreview);
  $$("[data-choose-directory]").forEach((button) => button.addEventListener("click", async () => {
    try {
      const dirHandle = await window.showDirectoryPicker({ mode: "readwrite" });
      $(`#${button.dataset.chooseDirectory}`).value = dirHandle.name;
      updatePreview();
    } catch (error) {
      if (error.name !== "AbortError") notify(error.message);
    }
  }));
  $("#copy-local-asr-command").addEventListener("click", async () => {
    const command = $("#local-qwen-install-command").textContent;
    if (!command || command === "当前系统不支持") {
      notify("Windows 暂不支持本地 Qwen3-ASR，请使用 API 模式");
      return;
    }
    try {
      await navigator.clipboard.writeText(command);
      notify("本地 Qwen 安装命令已复制");
    } catch {
      notify(command);
    }
  });
  $$("[data-clear-summary-key]").forEach((button) => button.addEventListener("click", async () => {
    if (!confirm("确认从系统安全凭据存储中删除这个 AI 总结 API Key？")) return;
    try {
      const status = await send("save-summary-credentials", {
        clearKeys: [button.dataset.clearSummaryKey]
      });
      renderSummaryProviderStatus(status.summaryConfigured || {});
      notify("API Key 已从 Keychain 删除");
    } catch (error) {
      notify(error.message);
    }
  }));
  $("#choose-summary-transcript").addEventListener("click", async (event) => {
    const button = event.currentTarget;
    try {
      button.disabled = true;
      button.textContent = "选择中…";
      await ensureNativeHost();
      const selected = await send("import-summary-transcript");
      await summarizeTranscriptPath(selected.path, button, $("#summary-action-status"));
    } catch (error) {
      $("#summary-action-status").textContent = error.message;
      notify(error.message);
    } finally {
      button.disabled = false;
      button.textContent = "选择已有转写稿并总结";
    }
  });
  $("#settings-form").addEventListener("submit", saveSettings);
  $("#reset-settings-button").addEventListener("click", () => $("#reset-settings-dialog").showModal());
  $("#backup-save-button").addEventListener("click", saveBackup);
  $("#backup-restore-button").addEventListener("click", restoreBackup);
  // 懒加载：不在设置页主动检测，只在真正使用时检测
}

function renderSummaryProviderStatus(configured = {}) {
  const node = $("#summary-provider-status");
  if (!node) return;
  const configuredCount = SUMMARY_PROVIDERS.filter((provider) => configured[provider.id]).length;
  node.classList.toggle("is-ready", configuredCount > 0);
  node.textContent = SUMMARY_PROVIDERS.map(
    (provider) => `${provider.label}：${configured[provider.id] ? "已配置" : "未配置"}`
  ).join(" · ");
}

function incrementPromptVersion(value) {
  const parts = String(value || "1.0.0").split(".");
  const last = Number(parts[parts.length - 1]);
  if (Number.isInteger(last)) {
    parts[parts.length - 1] = String(last + 1);
    return parts.join(".");
  }
  return `${value || "1.0.0"}.1`;
}

function summaryPromptById(id) {
  return state.summaryPromptDrafts.find((prompt) => prompt.id === id);
}

function syncSummaryPromptEditor() {
  const prompt = summaryPromptById(state.summaryPromptEditorId);
  if (!prompt || prompt.builtin || !$("#summary-prompt-content")) return;
  prompt.name = $("#summary-prompt-name").value.trim() || "自定义总结 Prompt";
  prompt.version = $("#summary-prompt-version").value.trim() || "1.0.0";
  prompt.content = $("#summary-prompt-content").value.trim();
}

function refreshSummaryPromptSelect(selectedId) {
  const select = $("#summary-prompt-select");
  select.innerHTML = state.summaryPromptDrafts.map((prompt) =>
    `<option value="${esc(prompt.id)}">${esc(prompt.name)} · v${esc(prompt.version)}${prompt.builtin ? "（内置）" : ""}</option>`
  ).join("");
  select.value = selectedId;
}

function loadSummaryPromptEditor(id) {
  const prompt = summaryPromptById(id) || state.summaryPromptDrafts[0];
  if (!prompt) return;
  state.summaryPromptEditorId = prompt.id;
  $("#summary-prompt-select").value = prompt.id;
  $("#summary-prompt-name").value = prompt.name;
  $("#summary-prompt-version").value = prompt.version;
  $("#summary-prompt-content").value = prompt.content;
  $("#summary-prompt-name").readOnly = Boolean(prompt.builtin);
  $("#summary-prompt-version").readOnly = Boolean(prompt.builtin);
  $("#summary-prompt-content").readOnly = Boolean(prompt.builtin);
  $("#delete-summary-prompt").disabled = Boolean(prompt.builtin);
  $("#activate-summary-prompt").disabled = prompt.id === state.settings.activeSummaryPromptId;
  const active = summaryPromptById(state.settings.activeSummaryPromptId) || state.summaryPromptDrafts[0];
  $("#active-prompt-badge").textContent = active
    ? `当前：${active.name} v${active.version}`
    : "未选择";
}

function initializeSummaryPromptManager(activeId) {
  if (!state.summaryPromptDrafts.length) return;
  state.settings.activeSummaryPromptId = activeId || state.summaryPromptDrafts[0].id;
  refreshSummaryPromptSelect(state.settings.activeSummaryPromptId);
  loadSummaryPromptEditor(state.settings.activeSummaryPromptId);
  $("#summary-prompt-select").addEventListener("change", (event) => {
    syncSummaryPromptEditor();
    loadSummaryPromptEditor(event.target.value);
  });
  $("#clone-summary-prompt").addEventListener("click", () => {
    syncSummaryPromptEditor();
    const source = summaryPromptById(state.summaryPromptEditorId) || state.summaryPromptDrafts[0];
    const copy = {
      id: `custom-${crypto.randomUUID()}`,
      name: `${source.name} 副本`,
      version: incrementPromptVersion(source.version),
      content: source.content,
      builtin: false
    };
    state.summaryPromptDrafts.push(copy);
    refreshSummaryPromptSelect(copy.id);
    loadSummaryPromptEditor(copy.id);
  });
  $("#activate-summary-prompt").addEventListener("click", () => {
    syncSummaryPromptEditor();
    state.settings.activeSummaryPromptId = state.summaryPromptEditorId;
    loadSummaryPromptEditor(state.summaryPromptEditorId);
    notify("已设为当前 Prompt，保存设置后生效");
  });
  $("#delete-summary-prompt").addEventListener("click", () => {
    const prompt = summaryPromptById(state.summaryPromptEditorId);
    if (!prompt || prompt.builtin || !confirm(`确认删除 Prompt 版本“${prompt.name}”？`)) return;
    state.summaryPromptDrafts = state.summaryPromptDrafts.filter((item) => item.id !== prompt.id);
    if (state.settings.activeSummaryPromptId === prompt.id) {
      state.settings.activeSummaryPromptId = state.summaryPromptDrafts[0].id;
    }
    refreshSummaryPromptSelect(state.settings.activeSummaryPromptId);
    loadSummaryPromptEditor(state.settings.activeSummaryPromptId);
  });
}

// 链接用 feed 数据自带的真实地址（RSS item 的 link 字段）——拼平台站点 URL 可能是死链。
function podcastLinkOf(item) {
  return item?.podcast?.link || item?.feedLink || (item?.type === "FEED" ? item.link : "") || "";
}

function episodeLinkOf(item) {
  return item?.link || "";
}

function renderPlayerAnchors(item = null) {
  const holder = $("#progress-anchors");
  if (!holder) return;
  const timeline = item ? XYZEpisodeContent.extractTimeline(episodeContentOf(item)) : [];
  const audioDuration = Number($("#audio")?.duration);
  const duration = Number.isFinite(audioDuration) && audioDuration > 0
    ? audioDuration
    : durationOf(item) || (timeline.at(-1)?.seconds || 0);
  holder.innerHTML = duration > 0
    ? timeline.map((entry) => {
      const left = Math.max(0, Math.min(100, entry.seconds / duration * 100));
      const tooltip = `${entry.label} ${entry.text || "继续收听"}`;
      return `<button
        type="button"
        style="--anchor-position:${left}%"
        data-progress-seconds="${entry.seconds}"
        data-tooltip="${esc(tooltip)}"
        title="${esc(tooltip)}"
        aria-label="${esc(`跳转到 ${entry.label} ${entry.text || ""}`)}"
      ></button>`;
    }).join("")
    : "";
  $$("[data-progress-seconds]", holder).forEach((button) => {
    button.addEventListener("click", () => seekToTimestamp(item, button.dataset.progressSeconds, { scroll: true }));
  });
  updateActiveProgressAnchor($("#audio")?.currentTime || 0);
}

function updateActiveProgressAnchor(seconds) {
  const anchors = $$("[data-progress-seconds]");
  let active = null;
  anchors.forEach((anchor) => {
    anchor.classList.remove("is-active");
    if (Number(anchor.dataset.progressSeconds) <= seconds + 0.25) active = anchor;
  });
  active?.classList.add("is-active");
}

async function copyLink(url, label) {
  if (!url) return notify(`当前没有可复制的${label}链接`);
  try { await navigator.clipboard.writeText(url); notify("链接已复制"); } catch { notify(url); }
}

function copyEpisodeLink(item) {
  return copyLink(episodeLinkOf(item), "单集");
}

function copyPodcastLink(item) {
  return copyLink(podcastLinkOf(item), "节目");
}

function updatePlayerLinkButtons(item = null) {
  // C-2 降级：转写/AI 总结统一以"有音频"为条件（ASR-only）
  const hasAudio = Boolean(audioOf(item));
  const summaryButton = $("#summarize-button");
  const summarized = Boolean(summaryRecordOf(item));
  $("#download-audio-button").disabled = !hasAudio;
  $("#transcribe-audio-button").disabled = !hasAudio;
  $("#transcribe-audio-button").textContent = transcriptActionLabel();
  $("#transcribe-audio-button").title = asrProviderLabel();
  summaryButton.disabled = !hasAudio;
  summaryButton.textContent = summarized ? "已 AI 总结" : "AI 总结";
  summaryButton.classList.toggle("is-complete", summarized);
  summaryButton.title = summarized
    ? "已有总结，再次点击可重新生成"
    : "ASR 转写并总结当前单集";
  // 订阅状态切换：已订阅→「查看节目」；未订阅（如随机试听）→「订阅节目」（点击订阅进我的订阅）
  const feedUrl = item?.feedUrl || "";
  const subscribed = Boolean(feedUrl) && state.subscribedFeedUrls.has(feedUrl);
  const viewButton = $("#view-podcast-button");
  viewButton.textContent = subscribed ? "查看节目" : "订阅节目";
  viewButton.title = subscribed ? "查看当前节目" : "订阅当前节目（添加到我的订阅）";
  viewButton.disabled = !feedUrl;
  $("#copy-episode-link-button").disabled = !episodeLinkOf(item);
  $("#copy-podcast-link-button").disabled = !podcastLinkOf(item);
}

async function resolveEpisode(item) {
  // feed 归一化数据自带完整字段（media.source.url/description/duration），直接返回。
  if (!item) return;
  return item;
}

async function downloadEpisodeAudio(item) {
  try {
    await ensureNativeHost();
    const episode = await resolveEpisode(item);
    const audio = audioOf(episode);
    if (!audio) return notify("这集暂时没有可下载的音频地址");
    const result = await send("download-audio", { payload: { url: audio, filename: audioFilenameOf(episode) } });
    if (result?.path) notify(`音频已保存：${result.path}`);
    else notify(state.settings?.downloadSaveAs ? "请选择本地保存位置" : "已开始下载音频");
  } catch (error) {
    notify(error.message);
  }
}

function transcriptTimelineOf(episode) {
  return XYZEpisodeContent.extractTimeline(episodeContentOf(episode))
    .map((entry) => ({
      seconds: entry.seconds,
      label: entry.label,
      title: entry.text || ""
    }));
}

function rememberTranscriptExport(episode, result) {
  const transcriptPath = result.markdown || result.md || result.txt;
  if (!transcriptPath) throw new Error("文字稿导出完成但未返回文件路径");
  state.currentTranscriptPath = transcriptPath;
  state.currentTranscriptEpisodeId = episodeIdOf(episode);
  state.currentTranscriptSegments = [];
  state.currentSummaryPath = "";
  return transcriptPath;
}

// 文字稿统一走 ASR（transcribeEpisodeAudio），无官方文字稿导出。

async function transcribeEpisodeAudio(item, button = null, { propagate = false } = {}) {
  const originalText = button?.textContent;
  try {
    await ensureNativeHost();
    const episode = await resolveEpisode(item);
    const audio = audioOf(episode);
    if (!audio) throw new Error("这集暂时没有可转写的音频地址");
    if (button) {
      button.disabled = true;
      button.textContent = "转写中…";
    }
    const providerLabel = state.settings?.asrProvider === "local_qwen"
      ? "本地 Qwen"
      : state.settings?.asrProvider === "doubao"
        ? "豆包"
        : "Qwen";
    setTranscriptionStatus(`${providerLabel} 长音频转写中，请保持窗口打开`);
    notify(`${providerLabel} ASR 正在转写，请保持窗口打开`);
    const filename = audioFilenameOf(episode);
    const result = await send("transcribe-audio", {
      payload: {
        url: audio,
        filename,
        baseName: filename.replace(/\.[^.]+$/, ""),
        language: "zh",
        episodeId: episodeIdOf(episode),
        episodeUrl: episodeLinkOf(episode),
        timeline: transcriptTimelineOf(episode)
      }
    });
    const transcriptPath = rememberTranscriptExport(episode, result);
    const timestampNote = result.chapterCount
      ? ` · 已按节目时间轴整理为 ${result.chapterCount} 个章节`
      : " · 节目未提供时间轴，已输出连续文稿";
    setTranscriptionStatus(`转写完成${timestampNote}：${transcriptPath}`, "success");
    notify(`转写完成：${transcriptPath}`);
    return transcriptPath;
  } catch (error) {
    setTranscriptionStatus(`转写失败：${error.message}`, "error");
    if (!propagate) notify(error.message);
    if (propagate) throw error;
    return null;
  } finally {
    if (button) {
      button.disabled = false;
      button.textContent = originalText;
    }
  }
}

// 文字稿统一走 ASR。
async function exportEpisodeTranscript(item, button = null, options = {}) {
  return transcribeEpisodeAudio(item, button, options);
}

function summaryProviderLabel(providerId = state.settings?.summaryProvider) {
  return SUMMARY_PROVIDERS.find((provider) => provider.id === providerId)?.label || providerId || "AI Provider";
}

function asrProviderLabel(providerId = state.settings?.asrProvider) {
  return {
    local_qwen: "本机 Qwen3-ASR（音频不外发）",
    qwen: "Qwen API",
    doubao: "豆包 API"
  }[providerId] || "当前 ASR 服务";
}

function ensureSummaryConsent() {
  if (state.settings?.summaryConsentAccepted) return Promise.resolve(true);
  const dialog = $("#summary-consent-dialog");
  $("#summary-consent-provider").textContent = summaryProviderLabel();
  $("#summary-consent-asr").textContent = asrProviderLabel();
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    dialog.addEventListener("close", () => finish(false), { once: true });
    $("#summary-consent-confirm").onclick = async () => {
      try {
        state.settings = await send("update-settings", {
          settings: { summaryConsentAccepted: true }
        });
        finish(true);
        dialog.close();
      } catch (error) {
        notify(error.message);
      }
    };
    dialog.showModal();
  });
}

function ensureResummarize(episode) {
  const record = summaryRecordOf(episode);
  if (!record) return Promise.resolve(true);
  const dialog = $("#resummarize-dialog");
  const createdAt = record.createdAt
    ? new Date(record.createdAt).toLocaleString("zh-CN")
    : "此前";
  $("#resummarize-detail").textContent = `${createdAt} 已生成过总结。`;
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    dialog.addEventListener("close", () => finish(false), { once: true });
    $("#resummarize-confirm").onclick = () => {
      finish(true);
      dialog.close();
    };
    dialog.showModal();
  });
}

async function summarizeTranscriptPath(
  transcriptPath,
  button = null,
  statusNode = null,
  { skipConsent = false, episodeId = "" } = {}
) {
  if (!transcriptPath) throw new Error("请先生成或选择 Markdown 转写稿");
  if (!skipConsent && !await ensureSummaryConsent()) return null;
  await ensureNativeHost();
  const originalText = button?.textContent;
  try {
    if (button) {
      button.disabled = true;
      button.textContent = "总结中…";
    }
    if (statusNode) statusNode.textContent = `${summaryProviderLabel()} 正在总结，请保持窗口打开`;
    setTranscriptionStatus(`${summaryProviderLabel()} AI 正在总结，请保持窗口打开`);
    const result = await send("summarize-transcript", {
      payload: { transcriptPath, episodeId }
    });
    const summaryPath = result.markdown;
    if (!summaryPath) throw new Error("AI 总结完成但未返回 Markdown 路径");
    state.currentSummaryPath = summaryPath;
    if (episodeId) {
      state.summaryHistory.set(episodeId, {
        markdown: summaryPath,
        provider: result.provider,
        model: result.model,
        createdAt: new Date().toISOString()
      });
      refreshSummaryIndicators(episodeId);
    }
    if (statusNode) statusNode.textContent = `总结完成：${summaryPath}`;
    setTranscriptionStatus(`AI 总结完成：${summaryPath}`, "success");
    notify("AI 总结完成");
    return result;
  } catch (error) {
    if (statusNode) statusNode.textContent = `总结失败：${error.message}`;
    setTranscriptionStatus(`AI 总结失败：${error.message}`, "error");
    throw error;
  } finally {
    if (button) {
      button.disabled = false;
      const completed = episodeId && state.summaryHistory.has(episodeId);
      button.textContent = completed ? "已 AI 总结" : originalText;
      button.classList.toggle("is-complete", Boolean(completed));
    }
  }
}

async function summarizeEpisode(item, button = null) {
  const episode = await resolveEpisode(item);
  const eid = episodeIdOf(episode);
  if (!eid) throw new Error("无法识别需要总结的单集");
  if (!await ensureResummarize(episode)) return null;
  if (!await ensureSummaryConsent()) return null;
  const hasMatchingTranscript = (
    state.currentTranscriptPath
    && state.currentTranscriptEpisodeId === eid
  );
  const transcriptPath = hasMatchingTranscript
    ? state.currentTranscriptPath
    : await exportEpisodeTranscript(episode, button, { propagate: true });
  return summarizeTranscriptPath(
    transcriptPath,
    button,
    null,
    { skipConsent: true, episodeId: eid }
  );
}

async function browseEpisode(item, { fromPlayer = false } = {}) {
  // feed 数据自带完整字段，无需补详情。
  // fromPlayer：播放条进入的标记——closeEpisode 据此让返回键回该节目归档页而非来源路由页。
  const eid = episodeIdOf(item);
  if (!eid) return;
  const view = {
    episode: item,
    loading: false,
    fromPlayer,
    scrollY: state.episodeView?.scrollY ?? window.scrollY
  };
  state.episodeView = view;
  $("#route-eyebrow").textContent = "EPISODE NOTES";
  $("#route-title").textContent = titleOf(view.episode);
  $("#back-button").hidden = false;
  renderRoute();
  window.scrollTo({ top: 0, behavior: "smooth" });
}

function isPlaying(episode) {
  return Boolean(episode && episodeIdOf(episode) === episodeIdOf(state.current) && !$("#audio").paused);
}

const PLAY_BUTTON_ICONS = {
  play: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5.14v13.72L19 12 8 5.14z"/></svg>',
  pause: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 5h3.6v14H7V5zm6.4 0H17v14h-3.4V5z"/></svg>'
};

function renderPlaybackButtons() {
  const playing = isPlaying(state.current);
  const button = $("#play-button");
  button.innerHTML = playing ? PLAY_BUTTON_ICONS.pause : PLAY_BUTTON_ICONS.play;
  button.classList.toggle("is-playing", playing);
  button.setAttribute("aria-label", playing ? "暂停" : "播放");
  $("[data-toggle-current-play]")?.replaceChildren(playing ? "暂停" : "播放");
  // 队列页「正在播放」行的播放/暂停按钮同步
  const nowToggle = $('[data-queue-action="toggle-now"]');
  if (nowToggle) nowToggle.textContent = playing ? "暂停" : "播放";
}

function togglePlayback(episode) {
  if (!episode) {
    if (state.queue.length) return playNextInQueue();
    return notify("先选择一集播客");
  }
  if (isPlaying(episode)) {
    state.playRequest++;
    state.playPending = false;
    $("#audio").pause();
    return;
  }
  return playEpisode(episode);
}

function readPlaybackValue(key, fallback) {
  try {
    return JSON.parse(localStorage.getItem(key)) ?? fallback;
  } catch {
    return fallback;
  }
}

function writePlaybackValue(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Playback remains available when the browser cannot persist it.
  }
}

function playbackSnapshot(episode) {
  const podcast = podcastOf(episode);
  return {
    type: "EPISODE",
    eid: episodeIdOf(episode),
    feedUrl: episode?.feedUrl || "", // 队列/恢复快照回查订阅用：closeEpisode 返回归档页、openPodcast 查订阅依赖
    description: episode?.description || "", // Show Notes 正文：进度条时间轴锚点、单集页章节解析依赖
    title: titleOf(episode),
    duration: durationOf(episode),
    image: { picUrl: imageOf(episode) },
    media: { source: { url: audioOf(episode) } },
    podcast: { pid: podcastIdOf(podcast), title: titleOf(podcast) }
  };
}

function showPlayerEpisode(episode) {
  state.current = episode;
  resetListenTimer(); // 换集：累计收听计时归零（满 30 秒才入历史表）
  if (state.currentTranscriptEpisodeId !== episodeIdOf(episode)) {
    state.currentTranscriptPath = "";
    state.currentTranscriptEpisodeId = "";
    state.currentTranscriptSegments = [];
  }
  state.currentSummaryPath = summaryRecordOf(episode)?.markdown || "";
  setTranscriptionStatus();
  updatePlayerLinkButtons(episode);
  $("#player-title").textContent = titleOf(episode);
  $("#player-subtitle").textContent = episode?.podcast?.title || episode?.podcast?.name || "播客单集";
  const image = imageOf(episode);
  $("#player-cover").innerHTML = image ? `<img src="${esc(image)}" alt="" />` : "<span>◌</span>";
}

function savedPosition(episode) {
  const seconds = Number(readPlaybackValue(POSITION_PREFIX + episodeIdOf(episode), 0));
  return Number.isFinite(seconds) ? Math.max(0, seconds) : 0;
}

// 进度条赋值统一走这里：滑块值 + 已播填充比例（--progress，黑色渐变见 app.css）
function setProgressBar(percent) {
  const bar = $("#progress");
  const clamped = Math.max(0, Math.min(100, Number(percent) || 0));
  bar.value = clamped;
  bar.style.setProperty("--progress", `${clamped}%`);
}

// 未开播预览：时间文本与进度条同步到待播位置（启动恢复与换集首载共用）。
// 两者必须同步：只写时间文本或把条归 0，metadata 到达前会出现
// 「时间显示已播 N 秒、进度条却停在 0」的比例错位。
function syncPlayerPreview(seconds, episode) {
  const total = durationOf(episode);
  $("#current-time").textContent = formatTime(seconds);
  $("#duration").textContent = formatTime(total);
  setProgressBar(total > 0 ? (Math.max(0, seconds) / total) * 100 : 0);
}

// 启动恢复上次播放预览（initPlayer 调用；独立成函数供回归测试驱动）
function restoreLastEpisodePreview() {
  const lastEpisode = readPlaybackValue(LAST_EPISODE_KEY, null);
  if (!episodeIdOf(lastEpisode)) return;
  showPlayerEpisode(lastEpisode);
  syncPlayerPreview(savedPosition(lastEpisode), lastEpisode);
}

function setPlayerPosition(audio, seconds) {
  if (!audio.src) return;
  state.pendingPosition = Math.max(0, seconds);
  state.pendingPositionResume = false;
  resetListenTimer(); // 手动 seek：累计收听计时归零（从头累计才算"听满 30 秒"）
  applyPendingPosition(audio);
}

function applyPendingPosition(audio) {
  if (state.pendingPosition === null || audio.readyState < 1 || audio.currentSrc !== audio.src) return;
  let seconds = state.pendingPosition;
  const duration = Number(audio.duration);
  const durationOk = Number.isFinite(duration) && duration > 0;
  // 续播位置距结尾不足 60 秒视为已听完：从头重播（手动拖条不受此规则影响）
  if (state.pendingPositionResume && durationOk && seconds >= 30 && seconds >= duration - 60) seconds = 0;
  audio.currentTime = durationOk ? Math.min(seconds, duration) : seconds;
  state.pendingPosition = null;
  state.pendingPositionResume = false;
  savePlayerPosition(audio);
}

function savePlayerPosition(audio, { ended = false } = {}) {
  if (!state.current || !audio.src || audio.currentSrc !== audio.src || state.pendingPosition !== null) return;
  const seconds = ended || audio.ended ? 0 : audio.currentTime;
  if (!Number.isFinite(seconds)) return;
  writePlaybackValue(POSITION_PREFIX + episodeIdOf(state.current), seconds);
  state.lastProgressWrite = Date.now();
}

async function playEpisode(item, { startAt = null, fromQueue = false } = {}) {
  const request = ++state.playRequest;
  state.playPending = true;
  const audio = $("#audio");
  try {
    const alreadyLoaded = audio.src && state.current && episodeIdOf(item) === episodeIdOf(state.current);
    const episode = alreadyLoaded ? state.current : await resolveEpisode(item);
    if (request !== state.playRequest) return;
    const eid = episodeIdOf(episode);
    if (!eid || !audioOf(episode)) return notify("这集暂时没有可播放的音频地址");
    if (!alreadyLoaded || fromQueue) {
      const removed = await updateQueue((queue) => {
        if (request !== state.playRequest) return false;
        return deleteQueuedEpisode(queue, eid);
      });
      if (request !== state.playRequest || (fromQueue && !removed)) return;
    }
    if (!alreadyLoaded) {
      audio.pause();
      savePlayerPosition(audio);
      showPlayerEpisode(episode);
      // 进度全本地（savedPosition 读 localStorage）。
      const base = startAt ?? savedPosition(episode);
      state.pendingPosition = base;
      state.pendingPositionResume = true;
      audio.src = audioOf(episode);
      writePlaybackValue(LAST_EPISODE_KEY, playbackSnapshot(episode));
      syncPlayerPreview(state.pendingPosition, episode);
      renderPlayerAnchors(episode);
    } else if (startAt !== null || fromQueue || audio.ended) {
      setPlayerPosition(audio, startAt ?? 0);
    }
    renderPlaybackButtons();
    await audio.play();
    // 本地收听状态：累计听满 30 秒才标记（timeupdate 驱动，开播不立即记）
    if (request === state.playRequest) resetListenTimer();
  } catch (error) {
    if (request === state.playRequest) notify(error.name === "NotAllowedError" ? "请点击底部播放按钮继续" : error.message);
  } finally {
    if (request === state.playRequest) state.playPending = false;
  }
}

function renderQueue() {
  $("#next-episode-button").disabled = state.queue.length === 0 || state.advancingQueue;
  renderQueuePageList(); // 队列页未渲染时为 no-op
}

// ── 我的队列页（侧边栏导航「我的队列」，替代原播放条「队列」弹窗）──
// 第一条恒为当前播放单集（#1，置顶）；队列条目自 #2 起按加入顺序排列，
// 支持播放/拖动重排/移除；「播完自动播放下一首」开关自旧弹窗迁此。
function renderQueuePage(root) {
  root.innerHTML = `
    <section>
      <div class="section-heading"><h2>我的队列</h2><span id="queue-count"></span></div>
      <label class="checkbox-row queue-autoplay-row"><input id="queue-autoplay" type="checkbox" /> 播完自动播放下一首</label>
      <div id="queue-page-list" class="result-list"></div>
    </section>`;
  const autoplay = $("#queue-autoplay");
  autoplay.checked = state.autoAdvance;
  autoplay.addEventListener("change", (event) => {
    state.autoAdvance = event.currentTarget.checked;
    writePlaybackValue(AUTO_ADVANCE_KEY, state.autoAdvance);
  });
  renderQueuePageList();
}

function renderQueuePageList() {
  const holder = $("#queue-page-list");
  if (!holder) return;
  const count = $("#queue-count");
  if (count) count.textContent = `MY QUEUE · ${state.queue.length} 待播`;
  const current = state.current && episodeIdOf(state.current) ? state.current : null;
  const rows = [];
  if (current) {
    rows.push(`<article class="episode-row queue-now-row">
      <div class="episode-thumb">${imageOf(current) ? `<img src="${esc(imageOf(current))}" alt="" />` : ""}</div>
      <div class="episode-meta"><strong>${esc(titleOf(current))}</strong><span>#1 · 正在播放</span></div>
      <div class="row-actions">
        <button class="row-action" data-queue-action="toggle-now">${isPlaying(current) ? "暂停" : "播放"}</button>
        <button class="row-action" data-queue-action="view-now">查看节目</button>
      </div>
    </article>`);
  }
  state.queue.forEach((entry, index) => {
    const eid = episodeIdOf(entry);
    const title = esc(titleOf(entry));
    // 待播行可拖动重排（与我的订阅页一致）：左键按住拖到目标行松手换位
    rows.push(`<article class="episode-row queue-drag-row" data-queue-eid="${esc(eid)}" data-index="${index}" draggable="true">
      <div class="episode-thumb">${imageOf(entry) ? `<img src="${esc(imageOf(entry))}" alt="" />` : ""}</div>
      <div class="episode-meta"><strong>${title}</strong><span>#${index + 2} · 待播</span></div>
      <div class="row-actions">
        <button class="row-action" data-queue-action="play">播放</button>
        <button class="row-action is-danger" data-queue-action="remove">移除</button>
      </div>
    </article>`);
  });
  holder.innerHTML = rows.length
    ? rows.join("")
    : '<div class="empty">队列为空。在单集行点「添加队列」会按顺序排到这里。</div>';
  // 事件绑定：每次重渲染后重绑（与历史页/订阅页同模式）
  $$("[data-queue-action]", holder).forEach((button) => button.addEventListener("click", (event) => {
    event.stopPropagation();
    const action = button.dataset.queueAction;
    if (action === "toggle-now") return togglePlayback(state.current);
    if (action === "view-now") return state.current ? openPodcast(state.current) : undefined;
    const row = button.closest("[data-queue-eid]");
    const eid = row?.dataset.queueEid || "";
    const index = state.queue.findIndex((entry) => episodeIdOf(entry) === eid);
    if (index === -1) return;
    if (action === "play") return playEpisode(state.queue[index], { fromQueue: true });
    if (action === "remove") return updateQueue((queue) => deleteQueuedEpisode(queue, eid));
  }));
  $$(".episode-row", holder).forEach((row) => row.addEventListener("click", (event) => {
    if (event.target.closest("button")) return;
    if (row.classList.contains("queue-now-row")) return browseEpisode(current);
    const entry = state.queue.find((item) => episodeIdOf(item) === row.dataset.queueEid);
    if (entry) browseEpisode(entry);
  }));
  bindQueueRowDrag(holder); // 待播行拖动重排（与我的订阅页一致）
}

// 队列待播行拖动重排（我的队列页）：左键按住行拖到目标行上松手 →
// 本地重排 state.queue 并持久化（QUEUE_KEY），重排后 renderQueue 重绘。
// 与 bindFeedCardDrag 同模式；「#1 正在播放」行不可拖（queue-now-row 无 draggable）。
function bindQueueRowDrag(holder) {
  let dragEid = "";

  const rowOf = (node) => node?.closest?.(".queue-drag-row");
  const eidAt = (node) => rowOf(node)?.dataset.queueEid || "";

  $$(".queue-drag-row", holder).forEach((row) => {
    row.addEventListener("dragstart", (event) => {
      dragEid = row.dataset.queueEid || "";
      row.classList.add("is-dragging");
      if (event.dataTransfer) {
        event.dataTransfer.effectAllowed = "move";
        try { event.dataTransfer.setData("text/plain", dragEid); } catch { /* 兼容忽略 */ }
      }
    });

    row.addEventListener("dragend", () => {
      dragEid = "";
      row.classList.remove("is-dragging");
      $$(".queue-drag-row", holder).forEach((r) => r.classList.remove("is-drag-over"));
    });

    row.addEventListener("dragover", (event) => {
      if (!dragEid) return;
      const targetEid = eidAt(row);
      if (!targetEid || targetEid === dragEid) return;
      event.preventDefault(); // 允许 drop
      if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
      row.classList.add("is-drag-over");
    });

    row.addEventListener("dragleave", () => row.classList.remove("is-drag-over"));

    row.addEventListener("drop", (event) => {
      event.preventDefault();
      row.classList.remove("is-drag-over");
      const fromEid = dragEid;
      dragEid = "";
      const toEid = eidAt(event.target);
      if (!fromEid || !toEid || fromEid === toEid) return;
      updateQueue((queue) => {
        const from = queue.findIndex((entry) => episodeIdOf(entry) === fromEid);
        const to = queue.findIndex((entry) => episodeIdOf(entry) === toEid);
        if (from < 0 || to < 0) return false;
        const [moved] = queue.splice(from, 1);
        queue.splice(to, 0, moved);
        return true;
      });
      notify("队列顺序已保存");
    });
  });
}

function readQueue() {
  const queue = readPlaybackValue(QUEUE_KEY, []);
  return Array.isArray(queue) ? queue.filter((entry) => episodeIdOf(entry)) : [];
}

function updateQueue(update) {
  return navigator.locks.request(QUEUE_KEY, () => {
    const queue = readQueue();
    const changed = update(queue);
    if (changed) writePlaybackValue(QUEUE_KEY, queue);
    state.queue = queue;
    renderQueue();
    return changed;
  });
}

async function addToQueue(episode, playNext = false) {
  const eid = episodeIdOf(episode);
  if (!eid) return;
  const changed = await updateQueue((queue) => {
    const index = queue.findIndex((entry) => episodeIdOf(entry) === eid);
    if (index >= 0 && !playNext) return false;
    const entry = index >= 0 ? queue.splice(index, 1)[0] : playbackSnapshot(episode);
    if (playNext) queue.unshift(entry);
    else queue.push(entry);
    return true;
  });
  if (!changed) return notify("这集已在播放队列");
  notify(playNext ? "已设为下一首" : "已加入播放队列");
}

function deleteQueuedEpisode(queue, eid) {
  const index = queue.findIndex((entry) => episodeIdOf(entry) === eid);
  if (index < 0) return false;
  queue.splice(index, 1);
  return true;
}

async function playNextInQueue() {
  const entry = readQueue()[0];
  if (!entry || state.advancingQueue) return;
  state.advancingQueue = true;
  renderQueue();
  try {
    await playEpisode(entry, { fromQueue: true });
  } finally {
    state.advancingQueue = false;
    renderQueue();
  }
}

function initQueue() {
  state.queue = readQueue();
  state.autoAdvance = readPlaybackValue(AUTO_ADVANCE_KEY, true) === true;
  // 「播完自动播放下一首」开关与队列列表的接线随队列页渲染（renderQueuePage）进行
  $("#next-episode-button").addEventListener("click", playNextInQueue);
  window.addEventListener("storage", (event) => {
    if (event.key === QUEUE_KEY) {
      state.queue = readQueue();
      renderQueue();
    }
    if (event.key === AUTO_ADVANCE_KEY) {
      state.autoAdvance = readPlaybackValue(AUTO_ADVANCE_KEY, true) === true;
      const box = $("#queue-autoplay"); // 队列页渲染时才存在
      if (box) box.checked = state.autoAdvance;
    }
  });
  renderQueue();
}

// 订阅走 RSS：openSubscribeDialog 粘地址 → feed-search 解析 → feed-add。

function openSubscribeDialog() {
  const input = $("#subscribe-input");
  const status = $("#subscribe-status");
  const confirm = $("#subscribe-confirm");
  if (!input || !status || !confirm) return;
  input.value = "";
  status.className = "code-status";
  status.textContent = "";
  confirm.disabled = false;
  $("#subscribe-dialog").showModal();
  input.focus();
}

// 「清除」键：清空输入框与状态提示，不关闭对话框
function clearSubscribeInput() {
  const input = $("#subscribe-input");
  const status = $("#subscribe-status");
  if (input) input.value = "";
  if (status) {
    status.className = "code-status";
    status.textContent = "";
  }
  input?.focus();
}

async function submitSubscribe() {
  const input = $("#subscribe-input");
  const status = $("#subscribe-status");
  const confirm = $("#subscribe-confirm");
  const value = input.value.trim();
  status.className = "code-status";
  if (!value) {
    status.className = "code-status is-error";
    status.textContent = "先粘贴一个 RSS 地址或节目页链接";
    return;
  }
  confirm.disabled = true;
  confirm.textContent = "解析中…";
  status.textContent = "正在解析订阅地址…";
  try {
    // 链接直接解析（RSS/小宇宙页/喜马拉雅专辑）；纯文字则走 iTunes 搜索选结果
    const resolved = await send("feed-search", { query: value, mode: "resolve" });
    let feedUrl = resolved.feedUrl || "";
    if (!feedUrl && Array.isArray(resolved.results)) {
      const first = resolved.results.find((item) => !item.blockedFeed && item.feedUrl);
      if (!first) throw new Error("iTunes 目录没有找到可订阅的节目（小宇宙官方 feed 受限的请粘节目页链接）");
      feedUrl = first.feedUrl;
    }
    if (!feedUrl) throw new Error("无法解析为 RSS 地址，请检查输入");
    status.textContent = "正在拉取 feed…";
    await addFeedSubscribe(feedUrl);
    status.className = "code-status is-success";
    status.textContent = "订阅成功";
    notify("已加入我的订阅");
    $("#subscribe-dialog").close();
    if (state.route === "subscriptions") loadSubscriptions();
  } catch (error) {
    status.className = "code-status is-error";
    status.textContent = error.message;
  } finally {
    confirm.disabled = false;
  }
}

async function saveSettings(event) {
  event.preventDefault();
  try {
    syncSummaryPromptEditor();
    if (state.summaryPromptDrafts.some((prompt) => !String(prompt.content || "").trim())) {
      throw new Error("AI 总结 Prompt 内容不能为空");
    }
    const asrCredentialStatus = await send("save-asr-credentials", {
      credentials: {
        qwenApiKey: $("#qwen-api-key").value.trim(),
        doubaoApiKey: $("#doubao-api-key").value.trim()
      }
    });
    const summaryCredentials = Object.fromEntries(SUMMARY_PROVIDERS.map((provider) => [
      provider.keyField,
      $(`#summary-${provider.id}-api-key`).value.trim()
    ]));
    const summaryCredentialStatus = await send("save-summary-credentials", {
      credentials: summaryCredentials
    });
    const summaryProviders = Object.fromEntries(SUMMARY_PROVIDERS.map((provider) => [
      provider.id,
      {
        endpoint: $(`#summary-${provider.id}-endpoint`).value.trim(),
        model: $(`#summary-${provider.id}-model`).value.trim()
      }
    ]));
    const keepConsent = Boolean(state.settings.summaryConsentAccepted);
    state.settings = await send("update-settings", {
      settings: {
        downloadFolder: "PodDesk音频",
        audioDownloadPath: $("#audio-download-path").value.trim(),
        transcriptDownloadPath: $("#transcript-download-path").value.trim(),
        summaryDownloadPath: $("#summary-download-path").value.trim(),
        downloadSaveAs: $("#download-save-as").checked,
        asrProvider: $("#asr-provider").value,
        localQwenModel: $("#local-qwen-model").value,
        qwenAsrEndpoint: $("#qwen-asr-endpoint").value.trim(),
        qwenAsrModel: $("#qwen-asr-model").value.trim(),
        doubaoAsrEndpoint: $("#doubao-asr-endpoint").value.trim(),
        doubaoAsrResourceId: $("#doubao-asr-resource-id").value.trim(),
        summaryProvider: $("#summary-provider").value,
        summaryProviders,
        summaryPromptVersions: state.summaryPromptDrafts.map((prompt) => ({ ...prompt })),
        activeSummaryPromptId: state.settings.activeSummaryPromptId,
        summaryConsentAccepted: keepConsent
      }
    });
    $("#qwen-api-key").value = "";
    $("#doubao-api-key").value = "";
    SUMMARY_PROVIDERS.forEach((provider) => {
      $(`#summary-${provider.id}-api-key`).value = "";
    });
    const providerNode = $("#asr-provider-status");
    if (providerNode) {
      providerNode.classList.toggle("is-ready", asrCredentialStatus.qwenConfigured || asrCredentialStatus.doubaoConfigured || asrCredentialStatus.localQwen?.available);
      providerNode.textContent = `本地 Qwen：${asrCredentialStatus.localQwen?.available ? "已安装" : "未安装"} · Qwen API：${asrCredentialStatus.qwenConfigured ? "已配置" : "未配置"} · 豆包 API：${asrCredentialStatus.doubaoConfigured ? "已配置" : "未配置"}`;
    }
    renderSummaryProviderStatus(summaryCredentialStatus.summaryConfigured || {});
    $("#audio-download-path").value = state.settings.audioDownloadPath;
    $("#transcript-download-path").value = state.settings.transcriptDownloadPath;
    $("#summary-download-path").value = state.settings.summaryDownloadPath;
    $("#audio-path-preview").textContent = state.settings.audioDownloadPath || "浏览器默认下载目录/PodDesk音频";
    $("#transcript-path-preview").textContent = state.settings.transcriptDownloadPath || "浏览器默认下载目录/PodDesk转写稿";
    $("#summary-path-preview").textContent = state.settings.summaryDownloadPath
      || state.settings.transcriptDownloadPath
      || "浏览器默认下载目录/PodDesk转写稿";
    updatePlayerLinkButtons(state.current);
    notify("设置已保存");
  } catch (error) {
    notify(error.message);
  }
}

// 恢复默认：清除全部已保存设置（后台 reset-settings 回落到 DEFAULT_SETTINGS），
// 重拉设置并重渲染设置页。订阅与收听历史不受影响。
async function resetSettingsToDefaults() {
  const dialog = $("#reset-settings-dialog");
  const confirmButton = $("#reset-settings-confirm");
  if (!dialog || !confirmButton) return;
  if (confirmButton.disabled) return;
  confirmButton.disabled = true;
  confirmButton.textContent = "恢复中…";
  try {
    state.settings = await send("reset-settings");
    dialog.close();
    notify("已恢复默认设置");
    if (state.route === "settings") renderRoute();
  } catch (error) {
    notify(error.message);
  } finally {
    confirmButton.disabled = false;
    confirmButton.textContent = "恢复默认";
  }
}

function initPlayer() {
  const audio = $("#audio");
  const closePlayerMenu = () => $("#player-more-menu").removeAttribute("open");
  $("#play-button").addEventListener("click", () => togglePlayback(state.current));
  // 播放器条封面/名称点击 → 当前单集的 episode notes（fromPlayer：返回键回节目归档页）；没在播则跳我的订阅
  $(".now-playing")?.addEventListener("click", () => {
    if (state.current) browseEpisode(state.current, { fromPlayer: true });
    else setRoute("subscriptions");
  });
  $("#skip-back").addEventListener("click", () => { audio.currentTime = Math.max(0, audio.currentTime - 15); });
  $("#skip-forward").addEventListener("click", () => { audio.currentTime = Math.min(audio.duration || Infinity, audio.currentTime + 30); });
  // 速度控件已上提为播放条常显按钮（原在 ⋮ 菜单内），无需再关菜单
  $("#speed-button").addEventListener("click", (event) => {
    const next = audio.playbackRate >= 2 ? 1 : audio.playbackRate + .5;
    audio.playbackRate = next;
    event.currentTarget.textContent = `播放速度 · ${next}×`;
  });
  $("#view-podcast-button").addEventListener("click", async (event) => {
    const button = event.currentTarget;
    if (!state.current) return notify("当前没有正在播放的节目");
    const feedUrl = state.current.feedUrl || "";
    if (!feedUrl) return notify("无法识别当前节目的订阅地址");
    if (state.subscribedFeedUrls.has(feedUrl)) return openPodcast(state.current);
    // 未订阅（如随机试听）：订阅后进「我的订阅」，按钮随即切换为「查看节目」
    button.disabled = true;
    try {
      await addFeedSubscribe(feedUrl);
      updatePlayerLinkButtons(state.current);
    } catch (error) {
      button.disabled = false;
      notify(error.message);
    }
  });
  $("#download-audio-button").addEventListener("click", () => {
    closePlayerMenu();
    return state.current ? downloadEpisodeAudio(state.current) : notify("当前没有正在播放的单集");
  });
  $("#transcribe-audio-button").addEventListener("click", (event) => {
    closePlayerMenu();
    return state.current ? exportEpisodeTranscript(state.current, event.currentTarget) : notify("当前没有正在播放的单集");
  });
  $("#summarize-button").addEventListener("click", (event) => {
    if (!state.current) return notify("当前没有正在播放的单集");
    summarizeEpisode(state.current, event.currentTarget).catch((error) => notify(error.message));
  });
  $("#copy-episode-link-button").addEventListener("click", () => {
    closePlayerMenu();
    return state.current ? copyEpisodeLink(state.current) : notify("当前没有正在播放的单集");
  });
  $("#copy-podcast-link-button").addEventListener("click", () => {
    closePlayerMenu();
    return state.current ? copyPodcastLink(state.current) : notify("当前没有正在播放的节目");
  });
  audio.addEventListener("play", renderPlaybackButtons);
  audio.addEventListener("playing", () => {
    // 累计听满 30 秒才计入历史表（noteListenProgress 在 timeupdate 驱动）
    if (state.current && !audio.paused && audio.currentSrc === audio.src) resetListenTimer();
  });
  audio.addEventListener("pause", () => {
    renderPlaybackButtons();
    savePlayerPosition(audio);
  });
  audio.addEventListener("loadedmetadata", () => {
    applyPendingPosition(audio);
    $("#duration").textContent = formatTime(audio.duration);
    renderPlayerAnchors(state.current);
  });
  audio.addEventListener("timeupdate", () => {
    if (state.pendingPosition !== null || audio.currentSrc !== audio.src) return;
    $("#current-time").textContent = formatTime(audio.currentTime);
    setProgressBar(audio.duration ? (audio.currentTime / audio.duration) * 100 : 0);
    updateActiveProgressAnchor(audio.currentTime);
    // 借鉴 AntennaPod：播放中每 5 秒节流落盘本地进度
    if (Date.now() - state.lastProgressWrite >= 5000) savePlayerPosition(audio);
    // 累计收听计时：满 30 秒才计入历史表（noteListenProgress 内部判定）
    noteListenProgress(audio);
  });
  audio.addEventListener("ended", () => {
    renderPlaybackButtons();
    savePlayerPosition(audio, { ended: true });
    // 听完自动出队：刚播完的单集若仍在队列里（如「下一首播放」插队后又被直接播放的边角情况），摘掉防残留
    const finishedEid = episodeIdOf(state.current);
    if (finishedEid) updateQueue((queue) => deleteQueuedEpisode(queue, finishedEid));
    if (state.autoAdvance && !state.playPending) playNextInQueue();
  });
  window.addEventListener("pagehide", () => {
    savePlayerPosition(audio);
  });
  $("#progress").addEventListener("input", (event) => {
    if (!Number.isFinite(audio.duration)) return;
    event.target.style.setProperty("--progress", `${event.target.value}%`); // 拖动中填充即时跟随，不等 timeupdate
    setPlayerPosition(audio, (event.target.value / 100) * audio.duration);
  });

  const volumeSlider = $("#volume");
  const volumeButton = $("#volume-button");
  const volumePopover = $("#volume-popover");
  const volumeIcons = {
    high: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 9v6h4l5 5V4L7 9H3zm13.5 3c0-1.77-1.02-3.29-2.5-4.03v8.05c1.48-.73 2.5-2.25 2.5-4.02zM14 3.23v2.06c2.89.86 5 3.54 5 6.71s-2.11 5.85-5 6.71v2.06c4.01-.91 7-4.49 7-8.77s-2.99-7.86-7-8.77z"/></svg>',
    low: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M18.5 12c0-1.77-1.02-3.29-2.5-4.03v8.05c1.48-.73 2.5-2.25 2.5-4.02zM5 9v6h4l5 5V4L9 9H5z"/></svg>',
    mute: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M16.5 12c0-1.77-1.02-3.29-2.5-4.03v2.21l2.45 2.45c.03-.2.05-.41.05-.63zm2.5 0c0 .94-.2 1.82-.54 2.64l1.51 1.51C20.63 14.91 21 13.5 21 12c0-4.28-2.99-7.86-7-8.77v2.06c2.89.86 5 3.54 5 6.71zM4.27 3L3 4.27 7.73 9H3v6h4l5 5v-6.73l4.25 4.25c-.67.52-1.42.93-2.25 1.18v2.06c1.38-.31 2.63-.95 3.69-1.81L19.73 21 21 19.73l-9-9L4.27 3zM12 4L9.91 6.09 12 8.18V4z"/></svg>'
  };
  const savedVolume = Number(state.settings?.volume);
  if (Number.isFinite(savedVolume)) audio.volume = Math.min(1, Math.max(0, savedVolume));
  const renderVolume = () => {
    const effective = audio.muted ? 0 : audio.volume;
    volumeButton.innerHTML = volumeIcons[effective === 0 ? "mute" : effective <= .5 ? "low" : "high"];
    volumeSlider.value = Math.round(effective * 100);
  };
  const persistVolume = () => {
    const next = audio.muted ? 0 : audio.volume;
    state.settings = { ...state.settings, volume: next };
    send("set-audio-volume", { volume: next }).catch(() => {});
  };
  volumeButton.addEventListener("click", (event) => {
    event.stopPropagation();
    const willOpen = volumePopover.hidden;
    volumePopover.hidden = !willOpen;
    volumeButton.setAttribute("aria-expanded", String(willOpen));
    if (willOpen) renderVolume();
  });
  document.addEventListener("click", (event) => {
    if (!event.target.closest(".volume-wrap")) {
      volumePopover.hidden = true;
      volumeButton.setAttribute("aria-expanded", "false");
    }
  });
  volumeSlider.addEventListener("input", (event) => {
    const value = Number(event.target.value) / 100;
    audio.volume = value;
    if (value > 0) audio.muted = false;
    renderVolume();
  });
  volumeSlider.addEventListener("change", persistVolume);
  renderVolume();

  // 恢复上次播放只用本地进度。
  restoreLastEpisodePreview();

  // 工具栏播放控制桥：播放态上报（▶ 角标）+ 接收 player-command（后退10/停止/前进30/退出）。
  const reportPlaying = () => {
    send("player-state", { playing: Boolean(state.current) && !audio.paused && Boolean(audio.src) }).catch(() => {});
  };
  audio.addEventListener("play", reportPlaying);
  audio.addEventListener("pause", reportPlaying);
  audio.addEventListener("ended", reportPlaying);
  audio.addEventListener("loadedmetadata", reportPlaying);
  chrome.runtime.onMessage.addListener((message) => {
    if (message?.type !== "player-command") return;
    const seekBy = { "seek-back-10": -10, "seek-forward-30": 30 }[message.command];
    if (seekBy !== undefined) {
      audio.currentTime = Math.min(Math.max(0, audio.currentTime + seekBy), audio.duration || Infinity);
      return;
    }
    if (message.command === "stop") {
      audio.pause();
      return;
    }
    if (message.command === "exit") window.close();
  });
}

async function init() {
  // 只读设置与总结历史（无登录态可拉）。
  const [settings, history] = await Promise.all([
    send("get-settings"),
    send("get-summary-history")
  ]);
  state.settings = settings;
  state.summaryHistory = new Map(Object.entries(history || {}));
  // 本地收听历史回填（playedAt 单字段 + 独立历史表 xyzListenHistory）
  loadPlayedAtIndex();
  loadListenHistory();
  loadBlockedDiscover(); // 为你精选拉黑名单回填（发现页渲染前就绪）
  loadSubscriptionFeeds().catch(() => {}); // 预热订阅列表：openPodcast（播放器条/单集页封面点击）可立即查到订阅
  setSidebarCollapsed(localStorage.getItem(SIDEBAR_COLLAPSED_KEY) === "true");
  $("#back-button").hidden = true;
  markConnection(); initPlayer(); initQueue(); renderRoute();
  $$(".nav-item").forEach((item) => item.addEventListener("click", () => setRoute(item.dataset.route)));
  // 侧边栏标语 = 随机播放入口：触发中禁用防连点，失败 toast 提示
  $("#sidebar-note").addEventListener("click", (event) => {
    const button = event.currentTarget;
    if (button.disabled) return;
    button.disabled = true;
    playRandomFromSubscriptions().catch((error) => notify(error.message)).finally(() => { button.disabled = false; });
  });
  $("#back-button").addEventListener("click", () => {
    if (state.episodeView) closeEpisode();
    else closePodcast();
  });
  $("#sidebar-toggle").addEventListener("click", () => setSidebarCollapsed(!document.body.classList.contains("sidebar-collapsed")));
  // RSS 订阅对话框接线（替代原登录对话框）
  $("#subscribe-confirm").addEventListener("click", submitSubscribe);
  $("#subscribe-clear").addEventListener("click", clearSubscribeInput);
  $("#subscribe-input").addEventListener("keydown", (event) => { if (event.key === "Enter") submitSubscribe(); });
  $("#reset-settings-confirm").addEventListener("click", resetSettingsToDefaults);
  $$("[data-close-dialog]").forEach((button) => button.addEventListener("click", () => button.closest("dialog").close()));
  document.addEventListener("click", (event) => {
    const activeMenu = event.target.closest(".action-menu");
    $$(".action-menu[open]").forEach((menu) => {
      if (menu !== activeMenu) menu.removeAttribute("open");
    });
  });
}

init().catch((error) => notify(error.message));
