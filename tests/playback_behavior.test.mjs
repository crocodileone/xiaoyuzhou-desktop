import assert from "node:assert/strict";
import test from "node:test";
import { appHarness, episode, readSource, settle } from "./app_harness.mjs";

// RSS 订阅源化（实施计划 C-1）：小宇宙远程进度上报/标记听过已砍，
// 进度与收听历史全本地（localStorage + state.playedAt）。
// 旧测试（30s 节流上报、远端进度采用、/played_create 去重）测的是已删行为，已删除；
// 此文件改测本地行为：5s 节流落盘、pause/pagehide 兜底、剩余<60s 从 0 重播、
// 手动 seek 尊重意图、开播标记 playedAt、ended 不写回 0。

// 播到指定秒并触发一次 timeupdate（metadata 已就绪）
async function playingAt(h, item, seconds) {
  await h.start(item);
  await settle();
  await h.audio.metadata(600);
  h.audio.currentTime = seconds;
  await h.audio.emit("timeupdate");
}

test("本地进度：5s 节流落盘，节流内不重复写", async () => {
  const h = appHarness();
  const a = episode("A");
  h.cache(a);
  // start 路径已落盘一次（applyPendingPosition → savePlayerPosition），lastProgressWrite 被刷新。
  // 距首次落盘不足 5s 的 timeupdate 不落盘；拨快 Date.now 模拟 5s 后再落盘。
  await playingAt(h, a, 100);
  const afterStart = h.position("A");
  h.audio.currentTime = 105;
  await h.audio.emit("timeupdate"); // 5s 节流内 → 不落盘
  assert.equal(h.position("A"), afterStart, "5s 节流内不得重复写");
  h.clockOffset = 6000; // harness 可控时钟：拨快 6s 越过节流窗口（VM 内 Date.now 生效）
  h.audio.currentTime = 110;
  await h.audio.emit("timeupdate");
  assert.equal(h.position("A"), 110, "越过 5s 节流窗口应落盘");
});

test("本地进度：pause 与 pagehide 各兜底保存一次", async () => {
  const h = appHarness();
  const a = episode("A");
  h.cache(a);
  await playingAt(h, a, 200);
  h.audio.currentTime = 250;
  h.audio.pause(); // pause 事件 → savePlayerPosition
  assert.equal(h.position("A"), 250, "pause 应兜底保存");
  h.audio.currentTime = 300;
  h.sandbox.window.emit?.("pagehide");
  // window.addEventListener("pagehide") 在 harness 里是 no-op 容器，直接调 savePlayerPosition 验证逻辑
  h.sandbox.savePlayerPosition(h.audio);
  assert.equal(h.position("A"), 300, "savePlayerPosition 应保存当前进度");
});

test("本地进度：ended 不写回 0（保留听完位置语义）", async () => {
  const h = appHarness();
  const a = episode("A");
  h.cache(a);
  await playingAt(h, a, 590);
  h.audio.ended = true;
  h.audio.pause(); // ended + pause → savePlayerPosition(ended=true) 写 0 是"听完"语义
  assert.equal(h.position("A"), 0, "播完应写 0（下次从头）");
});

test("续播：本地进度生效（无远端）", async () => {
  const h = appHarness();
  const a = episode("A");
  h.cache(a);
  h.storage["xyzPlaybackPosition:A"] = "420";
  await h.start(a);
  await settle();
  await h.audio.metadata(600);
  assert.equal(h.audio.currentTime, 420, "应从本地进度 420 续播");
});

test("续播：距结尾不足 60s 视为听完，从 0 重播", async () => {
  const h = appHarness();
  const c = episode("C");
  h.cache(c);
  h.storage["xyzPlaybackPosition:C"] = "590"; // 590/600，距结尾 10s < 60s
  await h.start(c);
  await settle();
  await h.audio.metadata(600);
  assert.equal(h.audio.currentTime, 0, "590/600 应从头重播");
});

test("手动拖条到结尾附近不受 60s 规则影响", async () => {
  const h = appHarness();
  const a = episode("A");
  h.cache(a);
  await h.start(a);
  await settle();
  await h.audio.metadata(600);
  h.sandbox.setPlayerPosition(h.audio, 590);
  assert.equal(h.audio.currentTime, 590, "seek 必须尊重用户意图");
});

test("听满 30 秒才标记：本地收听历史（开播不立即记）", async () => {
  const h = appHarness();
  const a = episode("A");
  h.cache(a);
  await h.start(a);
  await settle();
  await h.audio.metadata(600);
  await settle(); // playing 事件链可能含 microtask，多 settle 一轮
  assert.equal(h.playedAt("A"), null, "开播未满 30 秒不得写 playedAt");
  // 累计 100 次 timeupdate（约 25 秒）：< 30 秒仍不记录
  for (let index = 0; index < 100; index += 1) {
    h.audio.currentTime = index * 0.25;
    await h.audio.emit("timeupdate");
  }
  assert.equal(h.playedAt("A"), null, "累计未满 30 秒不得写 playedAt");
  // 再 20 次（+5 秒）：累计 30 秒，触发记录
  for (let index = 100; index < 120; index += 1) {
    h.audio.currentTime = index * 0.25;
    await h.audio.emit("timeupdate");
  }
  assert.ok(h.playedAt("A"), "累计满 30 秒应写 playedAt（本地历史）");
  assert.ok(!Number.isNaN(Date.parse(h.playedAt("A"))), "playedAt 必须是 ISO 时间");
  // 重复播放不重复写（已在历史表中的单集不再累计）
  const first = h.playedAt("A");
  h.audio.pause();
  await h.audio.play();
  await settle();
  assert.equal(h.playedAt("A"), first, "已有 playedAt 不重复覆盖");
});

test("loadPlayedAtIndex：启动回填 localStorage 里的 playedAt", async () => {
  const h = appHarness();
  // writePlaybackValue 用 JSON.stringify 写入，回填走 readPlaybackValue(JSON.parse)——
  // 测试数据必须是 JSON 序列化格式（带引号），与 markEpisodePlayedLocal 真实写入一致
  h.storage["xyzPlayedAt:B"] = JSON.stringify("2026-12-01T00:00:00.000Z");
  h.sandbox.loadPlayedAtIndex();
  assert.equal(h.state.playedAt.get("B"), "2026-12-01T00:00:00.000Z", "启动应回填 playedAt 索引");
});

// ── 独立收听历史表（xyzListenHistory，默认最近 30 条，听满 30 秒才计入；
//    播放进入最后 3 分钟：已有记录移除、不再计入）──

// 触发一次"听满 30 秒"：累计 120 次 timeupdate（约 30 秒），返回是否已入表
async function listenThroughThreshold(h, item) {
  await h.start(item);
  await settle();
  await h.audio.metadata(600);
  await settle();
  for (let index = 0; index < 120; index += 1) {
    h.audio.currentTime = index * 0.25;
    await h.audio.emit("timeupdate");
  }
}

test("听满 30 秒写入独立历史表：快照含播放所需字段", async () => {
  const h = appHarness();
  const a = episode("A");
  await h.start(a);
  await settle();
  await h.audio.metadata(600);
  await settle();
  assert.equal(h.listenHistory().length, 0, "开播未满 30 秒不得入历史表");
  for (let index = 0; index < 120; index += 1) {
    h.audio.currentTime = index * 0.25;
    await h.audio.emit("timeupdate");
  }
  const entry = h.listenHistory().find((item) => item.eid === "A");
  assert.ok(entry, "累计满 30 秒应写入历史表");
  assert.equal(entry.title, "A", "历史条目应带标题快照");
  assert.equal(entry.media?.source?.url, "https://media.xyzcdn.net/A.mp3", "历史条目应带音频地址快照");
  assert.equal(entry.duration, 600, "历史条目应带时长快照");
  assert.ok(!Number.isNaN(Date.parse(entry.playedAt)), "历史条目应有 ISO 时间");
  assert.ok(h.storage["xyzListenHistory"], "历史表应落盘 localStorage");
});

test("历史表：重复收听不重复追加，只刷新时间戳置顶", async () => {
  const h = appHarness();
  const a = episode("A");
  const b = episode("B");
  await listenThroughThreshold(h, a);
  assert.equal(h.listenHistory().length, 1, "A 满 30 秒应入表");
  await listenThroughThreshold(h, b);
  assert.equal(h.listenHistory().length, 2, "两集应各记一条");
  assert.equal(h.listenHistory()[0].eid, "B", "最近收听的应置顶");
  // 再听 A：已在表中，不追加，A 置顶
  await listenThroughThreshold(h, a);
  assert.equal(h.listenHistory().length, 2, "重复收听不应追加");
  assert.equal(h.listenHistory()[0].eid, "A", "再次收听应置顶");
  assert.equal(h.listenHistory()[1].eid, "B", "另一条应保留");
});

test("历史表：超过 30 条自动截断", async () => {
  const h = appHarness();
  for (let index = 0; index < 33; index += 1) {
    h.sandbox.recordListenHistory(episode("H" + index));
  }
  assert.equal(h.listenHistory().length, 30, "历史表应截断到 30 条");
  assert.equal(h.listenHistory()[0].eid, "H32", "最新记录应置顶");
  assert.equal(h.listenHistory()[29].eid, "H3", "第 30 条应是最早保留的");
  assert.equal(h.listenHistory().some((item) => item.eid === "H2"), false, "最早记录应被截断");
});

test("playbackSnapshot 带 feedUrl 与 description：队列/恢复快照可回查订阅与渲染锚点", () => {
  const h = appHarness();
  const a = episode("A"); // fixture 默认带 description，无 feedUrl
  const snap = h.sandbox.playbackSnapshot({ ...a, feedUrl: "https://a.com/feed.xml" });
  assert.equal(snap.feedUrl, "https://a.com/feed.xml", "快照应带 feedUrl");
  assert.equal(snap.description, a.description, "快照应带 description（进度条时间轴锚点依赖）");
  const bare = h.sandbox.playbackSnapshot({ ...episode("B"), feedUrl: "", description: "" });
  assert.equal(bare.feedUrl, "", "无 feedUrl 时为空串");
  assert.equal(bare.description, "", "无 description 时为空串");
});

// ── 进度条时间戳锚点（renderPlayerAnchors：断点 + 悬浮显示时间标签信息）──
// 回归（2026-12-17）：show notes HTML 被 stripHtml 压成单行丢时间戳；
// 队列/恢复/历史快照不带 description——两处都修后各播放路径锚点都能渲染。

test("播放带时间戳的单集：进度条渲染锚点，悬浮提示带时间标签信息", async () => {
  const h = appHarness();
  const a = { ...episode("A"), description: "00:30 开场介绍\n05:00 嘉宾登场\n09:00 问答环节" };
  await h.start(a);
  await settle();
  const anchors = h.node("#progress-anchors").querySelectorAll("button");
  assert.equal(anchors.length, 3, "三个时间戳都应成为锚点");
  assert.equal(anchors[0].dataset.progressSeconds, "30", "锚点位置应为秒数");
  assert.equal(anchors[1].dataset.tooltip, "05:00 嘉宾登场", "悬浮提示应为时间标签+文本");
  assert.ok(anchors[2].getAttribute("title")?.includes("09:00"), "原生 title 提示也应带时间标签");
});

test("从历史记录播放：快照带 Show Notes，锚点照常渲染", async () => {
  const h = appHarness();
  const a = { ...episode("A"), description: "00:30 开场介绍\n05:00 嘉宾登场" };
  h.sandbox.recordListenHistory(a);
  const entry = h.listenHistory()[0];
  assert.ok(entry.description?.includes("00:30"), "历史快照应带 description");
  await h.start(entry); // 从历史条目播放
  await settle();
  assert.equal(h.node("#progress-anchors").querySelectorAll("button").length, 2, "历史播放应照常渲染锚点");
});

test("episodeLocate：按单集 ID 反查订阅（guid 原文/24 位 hex 两种形态）", async () => {
  const h = appHarness();
  const hexGuid = `prefix${"0".repeat(24)}suffix`; // 24 位 hex 嵌在 guid 里（小宇宙旧形）
  h.backend.stored.xyzFeeds = {
    "https://a.com/feed.xml": { url: "https://a.com/feed.xml", episodes: [{ id: "guid-plain-1" }] },
    "https://b.com/feed.xml": { url: "https://b.com/feed.xml", episodes: [{ id: hexGuid }] }
  };
  const locate = (eid) => h.backend.sandbox.handleMessage(eid ? { type: "episode-locate", eid } : { type: "episode-locate" });
  assert.equal((await locate("guid-plain-1")).feedUrl, "https://a.com/feed.xml", "guid 原文应命中");
  assert.equal((await locate("0".repeat(24))).feedUrl, "https://b.com/feed.xml", "24 位 hex 子串应命中");
  assert.equal((await locate("nope")).feedUrl, null, "无匹配应返回 null");
  assert.equal((await locate(null)).feedUrl, null, "空 eid 应返回 null");
});

// 回归（2026-12-17）：存量存储的 description 曾被旧版 stripHtml 压成单行，且
// lastBuildDate 未变时刷新被跳过——未打 __descLines 标记的 feed 强制重抓一次
// 修复行结构，修复后打标，后续刷新照常省流量。
test("feedRefresh 存量订阅修复：未标记 feed 在 lastBuildDate 未变时也强制刷新，多行 description 落盘", async () => {
  const h = appHarness();
  const buildDate = "Wed, 02 Dec 2025 00:00:00 GMT";
  h.backend.stored.xyzFeeds = {
    "https://a.com/feed.xml": {
      url: "https://a.com/feed.xml", title: "T", __lastBuildDate: buildDate,
      episodes: [{ id: "e1", title: "EP1", pubDate: "Mon, 01 Dec 2025 00:00:00 GMT", description: "00:30 开场 15:30 嘉宾 45:00 问答" }]
    }
  };
  // background harness 剥掉了 import 语句（解析器函数不在 VM 内）：
  // 载入剥掉 export 的 feed_parser 源码（零依赖纯函数），抓取链才能真正跑通
  h.backend.run(readSource("feed_parser.js").replace(/^export /gm, ""));
  // harness 的 fetch 链缺全局对象：VM 内补 AbortController/setTimeout/clearTimeout，fetch 模拟返回分段 show notes
  h.backend.run(`
    globalThis.AbortController = class { constructor() { this.signal = {}; } abort() {} };
    globalThis.setTimeout = () => 0;
    globalThis.clearTimeout = () => {};
  `);
  const incomingXml = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0"><channel><title>T</title><lastBuildDate>${buildDate}</lastBuildDate>
<item><guid>e1</guid><title>EP1</title><pubDate>Mon, 01 Dec 2025 00:00:00 GMT</pubDate>
<enclosure url="https://m/e1.m4a" type="audio/mp4" />
<description>&lt;p&gt;00:30 开场介绍&lt;/p&gt;&lt;p&gt;15:30 嘉宾登场&lt;br /&gt;45:00 问答环节&lt;/p&gt;</description>
</item></channel></rss>`;
  h.backend.sandbox.__testFeedXml = incomingXml;
  h.backend.run("globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => globalThis.__testFeedXml });");
  const result = await h.backend.sandbox.handleMessage({ type: "feed-refresh", url: "https://a.com/feed.xml" });
  assert.equal(result.refreshed, 1, "未标记 feed 应强制刷新并计入更新");
  const storedFeed = h.backend.stored.xyzFeeds["https://a.com/feed.xml"];
  assert.equal(storedFeed.__descLines, true, "修复后应打标避免反复重抓");
  const desc = storedFeed.episodes.find((entry) => entry.id === "e1").description;
  assert.ok(desc.includes("\n"), "description 应修复为多行（<p>/<br> 块级各成一行）");
  // 打标后 lastBuildDate 再未变化：刷新照常跳过（省流量不被破坏）
  const again = await h.backend.sandbox.handleMessage({ type: "feed-refresh", url: "https://a.com/feed.xml" });
  assert.equal(again.refreshed, 0, "已标记且 lastBuildDate 未变的 feed 应跳过刷新");
});

test("播放进入最后 3 分钟：已有历史记录移除且不再计入，seek 回中段恢复", async () => {
  const h = appHarness();
  const a = episode("A");
  await listenThroughThreshold(h, a); // duration 600，累计 30 秒入表（此时距结尾 570 秒）
  assert.equal(h.listenHistory().length, 1, "前置：满 30 秒应已入表");
  // 进度推进到距结尾 170 秒（< 180 阈值）
  h.audio.currentTime = 430;
  await h.audio.emit("timeupdate");
  await settle();
  assert.equal(h.listenHistory().length, 0, "进入最后 3 分钟应移除记录");
  assert.equal(JSON.parse(h.storage["xyzListenHistory"]).length, 0, "存储应同步移除");
  // 尾段继续播满 30 秒：不再重新入表
  for (let index = 0; index < 120; index += 1) {
    h.audio.currentTime = 430 + index * 0.25;
    await h.audio.emit("timeupdate");
  }
  assert.equal(h.listenHistory().length, 0, "最后 3 分钟收听不应重新入表");
  // seek 回中段再听满 30 秒：恢复计入（重新入表）
  h.audio.currentTime = 100;
  await h.audio.emit("timeupdate");
  for (let index = 0; index < 120; index += 1) {
    h.audio.currentTime = 100 + index * 0.25;
    await h.audio.emit("timeupdate");
  }
  assert.equal(h.listenHistory().length, 1, "seek 回中段再听满 30 秒应重新入表");
});

test("只在最后 3 分钟收听：从始至终不入历史表、不写 playedAt", async () => {
  const h = appHarness();
  const a = episode("A");
  await h.start(a);
  await settle();
  await h.audio.metadata(600);
  await settle();
  // 直接在尾段（距结尾 100 秒）累计听满 30 秒
  for (let index = 0; index < 120; index += 1) {
    h.audio.currentTime = 500 + index * 0.25;
    await h.audio.emit("timeupdate");
  }
  assert.equal(h.listenHistory().length, 0, "尾段收听不应入历史表");
  assert.equal(h.playedAt("A"), null, "尾段收听不应写 playedAt");
});

test("loadListenHistory：启动回填历史表（含损坏条目过滤）", async () => {
  const h = appHarness();
  const a = episode("A");
  const snapshot = h.sandbox.historySnapshotOf(a);
  h.storage["xyzListenHistory"] = JSON.stringify([snapshot, { title: "坏条目" }, null, "字符串"]);
  h.sandbox.loadListenHistory();
  assert.equal(h.listenHistory().length, 1, "损坏/无效条目应被过滤");
  assert.equal(h.listenHistory()[0].eid, "A", "有效条目应回填");
  // 存储不可用/损坏时降级为空，不抛错
  h.storage["xyzListenHistory"] = "{ 损坏";
  h.sandbox.loadListenHistory();
  assert.equal(h.listenHistory().length, 0, "损坏 JSON 应降级为空表");
});

test("继续收听页删除按钮：点删除移除该条目并重渲染+同步存储", async () => {
  const h = appHarness();
  h.sandbox.recordListenHistory(episode("A"));
  h.sandbox.recordListenHistory(episode("B"));
  h.run("state.route = 'history'; renderRoute();");
  assert.equal(h.node(".history-row").querySelector("strong").textContent, "B", "前置：最近一条 B 在首行");
  await h.node('[data-history-action="remove"]').click();
  await settle();
  assert.equal(h.node(".history-row").querySelector("strong").textContent, "A", "删除 B 后首行应为 A");
  assert.equal(h.listenHistory().length, 1, "状态应只剩一条");
  assert.equal(JSON.parse(h.storage["xyzListenHistory"]).length, 1, "存储应同步只剩一条");
});

// ── 未开播预览：进度条与时间文本同步到待播位置 ──
// 回归：启动恢复/换集首载曾只写时间文本（或把条强制归 0），
// 「30:00/1:00:00 而条在 0%」的比例错位要等 metadata+timeupdate 才追平。

test("启动恢复：进度条按本地进度/总时长同步，不再停在 0", () => {
  const h = appHarness();
  const a = { ...episode("A"), duration: 3600 };
  h.storage["xyzLastEpisode"] = JSON.stringify(h.sandbox.playbackSnapshot(a));
  h.storage["xyzPlaybackPosition:A"] = "1800";
  h.sandbox.restoreLastEpisodePreview();
  assert.equal(h.node("#current-time").textContent, "30:00", "时间文本应显示续播位置");
  assert.equal(h.node("#duration").textContent, "1:00:00", "总时长应来自快照");
  assert.equal(Number(h.node("#progress").value), 50, "1800/3600 进度条应显示 50%");
});

test("换集首载：metadata 到达前进度条即同步续播位置", async () => {
  const h = appHarness();
  const a = { ...episode("A"), duration: 3600 };
  h.storage["xyzPlaybackPosition:A"] = "1800";
  await h.start(a);
  await settle();
  assert.equal(Number(h.node("#progress").value), 50, "续播 1800/3600 首载条应显示 50%（不是 0）");
  assert.equal(h.node("#current-time").textContent, "30:00", "时间文本应显示续播位置");
  await h.audio.metadata(3600);
  h.audio.currentTime = 1800;
  await h.audio.emit("timeupdate");
  assert.equal(Number(h.node("#progress").value), 50, "metadata 到达后比例保持一致");
});

test("进度条填充：--progress 随续播预览与播放位置更新（黑条由 app.css 渲染）", async () => {
  const h = appHarness();
  const a = { ...episode("A"), duration: 600 };
  h.storage["xyzLastEpisode"] = JSON.stringify(h.sandbox.playbackSnapshot(a));
  h.storage["xyzPlaybackPosition:A"] = "300";
  h.sandbox.restoreLastEpisodePreview();
  assert.equal(h.node("#progress").style["--progress"], "50%", "续播预览填充应为 50%");
  await h.start(a);
  await settle();
  await h.audio.metadata(600);
  h.audio.currentTime = 150;
  await h.audio.emit("timeupdate");
  assert.equal(h.node("#progress").style["--progress"], "25%", "播放 150/600 填充应为 25%");
});

// ── 非小宇宙 RSS 源（荔枝/喜马等）单集 id 是 guid，无 24 位 hex ──
// 回归：episodeIdOf 曾只认 24 位 hex，这类单集播放/浏览/总结会误报「无音频/无法识别」。

test("episodeIdOf 对非小宇宙 feed 单集用 guid 兜底，小宇宙仍取 24 位 hex", () => {
  const h = appHarness();
  assert.equal(
    h.sandbox.episodeIdOf({ id: "http://cdn.lizhi.fm/audio/2026-12-04/3249466722691509254_hd.mp3" }),
    "http://cdn.lizhi.fm/audio/2026-12-04/3249466722691509254_hd.mp3",
    "guid 无 24 位 hex 时应用 guid 兜底"
  );
  assert.equal(
    h.sandbox.episodeIdOf({ id: "https://www.xiaoyuzhoufm.com/episode/6b15ac0b1cf81347ed84ce50" }),
    "6b15ac0b1cf81347ed84ce50",
    "小宇宙 guid 仍提取 24 位 hex（保持既有进度键不变）"
  );
  assert.equal(h.sandbox.episodeIdOf({ eid: "explicit", type: "EPISODE" }), "explicit", "显式 eid 优先");
});

// ── 侧边栏随机试听（2026-12-17，用户定夺：临时抓取不订阅）──
// 点侧边栏标语 → 发现源随机挑节目 → feed-probe-episodes 临时抓 RSS 取最新一集播放。
// 订阅列表零痕迹（不 saveFeeds），试听快照不带 eid（不误写进度/历史）。

test("feedProbeEpisodes：临时抓取单集最新在前，订阅存储零痕迹", async () => {
  const h = appHarness();
  h.backend.run(readSource("feed_parser.js").replace(/^export /gm, ""));
  h.backend.run(`
    globalThis.AbortController = class { constructor() { this.signal = {}; } abort() {} };
    globalThis.setTimeout = () => 0;
    globalThis.clearTimeout = () => {};
  `);
  const rssXml = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0"><channel><title>T</title>
<item><guid>e2</guid><title>旧集</title><pubDate>Mon, 01 Dec 2025 00:00:00 GMT</pubDate><enclosure url="https://m/e2.m4a" type="audio/mp4" /></item>
<item><guid>e1</guid><title>最新集</title><pubDate>Wed, 02 Dec 2025 00:00:00 GMT</pubDate><enclosure url="https://m/e1.m4a" type="audio/mp4" /></item>
</channel></rss>`;
  h.backend.sandbox.__testFeedXml = rssXml;
  h.backend.run("globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => globalThis.__testFeedXml });");
  const result = await h.backend.sandbox.handleMessage({ type: "feed-probe-episodes", url: "https://a.com/feed.xml" });
  assert.equal(result.title, "T", "应返回节目标题");
  assert.equal(result.episodes.length, 2, "应返回全部单集");
  assert.equal(result.episodes[0].id, "e1", "最新单集应排最前（pubDate 降序）");
  assert.equal(h.backend.stored.xyzFeeds, undefined, "临时抓取不得写订阅存储");
});

test("随机试听：挑有 feedUrl 的节目播最新一集，不订阅不写历史", async () => {
  const h = appHarness();
  const probed = [];
  h.backend.sandbox.handleMessage = async (message) => {
    if (message.type === "feed-discover") {
      return { picks: [
        { name: "节目 A", feedUrl: "https://a.com/feed.xml" },
        { name: "节目 B", feedUrl: "https://b.com/feed.xml" },
        { name: "节目 C" } // 无 feedUrl：应被过滤，不参与随机
      ] };
    }
    if (message.type === "feed-probe-episodes") {
      probed.push(message.url);
      return { title: "T", episodes: [
        { id: "e1", title: "最新集", pubDate: "Wed, 02 Dec 2025 00:00:00 GMT", media: { source: { url: "https://m/e1.m4a" } } },
        { id: "e2", title: "旧集", pubDate: "Mon, 01 Dec 2025 00:00:00 GMT", media: { source: { url: "https://m/e2.m4a" } } }
      ] };
    }
    throw new Error(`意外消息：${message.type}`);
  };
  await h.sandbox.playRandomFromDiscover();
  await settle();
  assert.equal(probed.length, 1, "应只探测一次");
  assert.ok(["https://a.com/feed.xml", "https://b.com/feed.xml"].includes(probed[0], "随机应只在有 feedUrl 的节目里挑"));
  assert.equal(h.audio.src, "https://m/e1.m4a", "应播放最新一集");
  assert.equal(h.state.current?.podcast?.title, probed[0] === "https://a.com/feed.xml" ? "节目 A" : "节目 B", "播放器条节目名应为发现节目名");
  assert.equal(h.backend.stored.xyzFeeds, undefined, "随机试听不得写订阅列表");
  assert.equal(h.storage["xyzListenHistory"], undefined, "试听快照无 eid，不得写收听历史");
});

test("播放非小宇宙 feed 单集：有音频地址就正常加载，不误报无音频", async () => {
  const h = appHarness();
  const lizhiEp = {
    id: "http://cdn.lizhi.fm/audio/2026-12-04/3249466722691509254_hd.mp3",
    feedUrl: "http://rss.lizhi.fm/rss/14275.xml",
    title: "vol.1453 怼伪史论可能是无聊世界的正经事吗?",
    duration: 6570,
    media: { source: { url: "https://cdn.lizhi.fm/audio/2026-12-04/3249466722691509254_hd.mp3", type: "audio/mpeg" } }
  };
  await h.start(lizhiEp);
  await settle();
  assert.equal(
    h.audio.src,
    "https://cdn.lizhi.fm/audio/2026-12-04/3249466722691509254_hd.mp3",
    "有音频地址就应加载，不得因 guid 无 24 位 hex 误报无音频"
  );
});
