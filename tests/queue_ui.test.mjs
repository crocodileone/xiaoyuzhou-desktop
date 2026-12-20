import assert from "node:assert/strict";
import test from "node:test";
import { appHarness, episode, readSource, settle } from "./app_harness.mjs";

// ── 队列重构（2026-12-17，用户定夺）──
// 播放条「队列」按钮+弹窗移除，队列管理迁侧边栏「我的队列」页面；
// 「播放速度」从 ⋮ 菜单上提为播放条常显按钮；
// 归档页单集行顶层「查看节目」→「添加队列」（⋮ 菜单去重只留「下一首播放」）；
// 播放条「查看节目」按订阅状态切换：未订阅→「订阅节目」（点击订阅进我的订阅）。

const rssXml = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0"><channel><title>T</title><lastBuildDate>Wed, 02 Dec 2025 00:00:00 GMT</lastBuildDate>
<item><guid>e1</guid><title>最新集</title><pubDate>Wed, 02 Dec 2025 00:00:00 GMT</pubDate><enclosure url="https://m/e1.m4a" type="audio/mp4" /></item>
</channel></rss>`;

// 载入解析器源码 + fetch 链 globals + 模拟 RSS（feed-add 等抓取路径在 harness 里才能真正跑通）
function withFetchMock(h, xml = rssXml) {
  h.backend.run(readSource("feed_parser.js").replace(/^export /gm, ""));
  h.backend.run(`
    globalThis.AbortController = class { constructor() { this.signal = {}; } abort() {} };
    globalThis.setTimeout = () => 0;
    globalThis.clearTimeout = () => {};
  `);
  h.backend.sandbox.__testFeedXml = xml;
  h.backend.run("globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => globalThis.__testFeedXml });");
}

test("我的队列页：当前播放 #1 置顶，队列条目自 #2 按加入顺序排列", async () => {
  const h = appHarness();
  h.state.current = episode("now");
  h.state.queue = [episode("q1"), episode("q2")];
  h.run("state.route = 'queue'; renderRoute();");
  await settle();
  const rows = h.node("#queue-page-list").querySelectorAll(".episode-row");
  assert.equal(rows.length, 3, "当前播放 + 2 队列条目应共 3 行");
  assert.ok(rows[0].classList.contains("queue-now-row"), "首行应为正在播放行");
  assert.ok(rows[0].querySelector("span").textContent.includes("#1"), "当前播放应标 #1");
  assert.ok(rows[1].querySelector("span").textContent.includes("#2"), "第一条队列应标 #2");
  assert.ok(rows[2].querySelector("span").textContent.includes("#3"), "第二条队列应标 #3");
  assert.equal(rows[0].dataset.queueEid, undefined, "正在播放行不带队列 eid（不可移除/调序）");
  assert.equal(rows[1].dataset.queueEid, "q1", "队列行应带 eid");
});

test("我的队列页：移除/播放动作各归其位，待播行可拖动重排", async () => {
  const h = appHarness();
  // 走真实 addToQueue 入队（updateQueue 从 storage 读队列，只赋值 state.queue 不落盘会被读空）
  await h.sandbox.addToQueue(episode("q1"));
  await h.sandbox.addToQueue(episode("q2"));
  await settle();
  h.run("state.route = 'queue'; renderRoute();");
  await settle();
  const list = h.node("#queue-page-list");
  // 移除 q2（按钮文案「移除」，2026-12-20 用户定夺改回）
  const q2Row = list.querySelectorAll(".episode-row")[1];
  assert.ok(q2Row.querySelector('[data-queue-action="remove"]').textContent.includes("移除"), "条目按钮文案应为「移除」");
  // 待播行应可拖动（无 ↑↓ 箭头按钮）
  assert.ok(q2Row.classList.contains("queue-drag-row"), "待播行应带 queue-drag-row 可拖标记");
  assert.equal(q2Row.querySelector('[data-queue-action="move-up"]'), null, "不应再有 ↑ 箭头按钮");
  assert.equal(q2Row.querySelector('[data-queue-action="move-down"]'), null, "不应再有 ↓ 箭头按钮");
  // 拖动重排：q1（首条）拖到 q2 上 → 顺序交换
  const rows = list.querySelectorAll(".episode-row").filter((r) => r.classList.contains("queue-drag-row"));
  assert.equal(rows.length, 2, "应有 2 条可拖待播行");
  const dataTransfer = { effectAllowed: "", dropEffect: "", setData() {}, getData: () => "" };
  const emit = (node, type) => node.emit(type, { target: node, dataTransfer });
  emit(rows[0], "dragstart");   // 按住 q1
  emit(rows[1], "dragover");    // 拖到 q2 上
  assert.ok(rows[1].classList.contains("is-drag-over"), "拖过目标行应给落点提示");
  await emit(rows[1], "drop");  // 松手
  await settle();
  assert.equal(h.state.queue.map((e) => e.eid).join(","), "q2,q1", "drop 后队列顺序应交换");
  // 移除 q2：此时 q2 在首位
  const q2Row2 = list.querySelectorAll(".episode-row").filter((r) => r.classList.contains("queue-drag-row"))[0];
  await q2Row2.querySelector('[data-queue-action="remove"]').click();
  await settle();
  assert.equal(h.state.queue.length, 1, "移除后队列应只剩一条");
  assert.equal(h.state.queue[0].eid, "q1", "应移除的是 q2");
  // 播放：fromQueue 播放后应从队列移除并加载音频
  const onlyRow = list.querySelectorAll(".episode-row")[0];
  await onlyRow.querySelector('[data-queue-action="play"]').click();
  await settle();
  assert.equal(h.state.queue.length, 0, "fromQueue 播放后应出队");
  assert.equal(h.audio.src, "https://media.xyzcdn.net/q1.mp3", "应加载该集音频");
});

test("听完自动出队：ended 把当前单集从队列摘掉", async () => {
  const h = appHarness();
  // 走真实链路：q1 入队 → fromQueue 播放（播放时即出队）→ 再手动放回队列模拟残留 → 听完
  await h.sandbox.addToQueue(episode("q1"));
  await h.sandbox.playEpisode(h.state.queue[0], { fromQueue: true });
  await settle();
  assert.equal(h.state.queue.length, 0, "fromQueue 播放后应已出队");
  // 模拟边角残留：播放中的单集又出现在队列里（如「下一首播放」插队后再被直接播放）
  h.run(`updateQueue((queue) => { queue.push(playbackSnapshot(state.current)); return true; });`);
  await settle();
  assert.equal(h.state.queue.length, 1, "前置：队列应含播放中的 q1");
  // 听完：audio ended → 自动出队（先 metadata 让进度保存前置条件成立，与 playback_behavior 同款模拟）
  await h.audio.metadata(600);
  h.audio.currentTime = 590;
  h.audio.ended = true;
  await h.audio.emit("ended");
  await settle();
  assert.equal(h.state.queue.length, 0, "听完后应自动出队");
  assert.equal(h.position("q1"), 0, "听完进度应写 0（原有语义不受影响）");
});

test("我的队列页：autoplay 开关迁移至此并落盘", async () => {
  const h = appHarness();
  h.run("state.route = 'queue'; renderRoute();");
  await settle();
  const box = h.node("#queue-autoplay");
  assert.ok(box, "队列页应有 autoplay 开关");
  assert.equal(box.checked, true, "默认应勾选（autoAdvance 默认 true）");
  box.checked = false;
  await box.emit("change");
  await settle();
  assert.equal(h.state.autoAdvance, false, "取消勾选应更新状态");
  assert.equal(JSON.parse(h.storage["xyzAutoAdvance"]), false, "应落盘");
});

test("归档页单集行：顶层按钮为「添加队列」，点击入队末尾", async () => {
  const h = appHarness();
  const holder = h.sandbox.document.createElement("div");
  holder.innerHTML = h.sandbox.podcastEpisodeRow(episode("A"), 0);
  assert.ok(holder.innerHTML.includes("添加队列"), "顶层按钮应为添加队列");
  assert.ok(!holder.innerHTML.includes("查看节目"), "顶层不应再有查看节目");
  assert.ok(!holder.innerHTML.includes(">加入队列<"), "⋮ 菜单不应重复「加入队列」（只留下一首播放）");
  assert.ok(holder.innerHTML.includes("下一首播放"), "⋮ 菜单应保留下一首播放");
  h.sandbox.bindPodcastEpisodeRows(holder, [episode("A")]);
  await holder.querySelector('[data-episode-action="queue"]').click();
  await settle();
  assert.equal(h.state.queue.length, 1, "点击添加队列应入队");
  assert.equal(h.state.queue[0].eid, "A", "入队的应是 A");
});

test("播放条节目按钮：未订阅显示「订阅节目」，点击订阅进我的订阅并切换为「查看节目」", async () => {
  const h = appHarness();
  withFetchMock(h);
  h.state.current = { ...episode("A"), feedUrl: "https://a.com/feed.xml" };
  h.run("updatePlayerLinkButtons(state.current)");
  const button = h.node("#view-podcast-button");
  assert.equal(button.textContent, "订阅节目", "未订阅应显示订阅节目");
  assert.equal(button.disabled, false, "有 feedUrl 应可点");
  await button.click();
  await settle();
  assert.ok(h.state.subscribedFeedUrls.has("https://a.com/feed.xml"), "订阅集合应包含新订阅");
  assert.ok(h.state.subscriptions.some((entry) => entry.url === "https://a.com/feed.xml"), "我的订阅列表应包含新订阅");
  assert.equal(h.node("#view-podcast-button").textContent, "查看节目", "订阅后按钮应切换为查看节目");
  // 再点：走 openPodcast 进归档页
  await h.node("#view-podcast-button").click();
  await settle();
  assert.equal(h.state.podcastView?.feed?.url, "https://a.com/feed.xml", "已订阅点击应进归档页");
});

test("播放条节目按钮：已订阅直接显示「查看节目」，无 feedUrl 禁用", async () => {
  const h = appHarness();
  h.state.current = { ...episode("A"), feedUrl: "https://a.com/feed.xml" };
  h.state.subscribedFeedUrls.add("https://a.com/feed.xml");
  h.run("updatePlayerLinkButtons(state.current)");
  assert.equal(h.node("#view-podcast-button").textContent, "查看节目", "已订阅应显示查看节目");
  h.state.current = episode("B"); // 无 feedUrl
  h.run("updatePlayerLinkButtons(state.current)");
  assert.equal(h.node("#view-podcast-button").disabled, true, "无 feedUrl 应禁用");
});

test("播放条结构：速度按钮上提常显，队列按钮与弹窗移除，侧边栏有我的队列", () => {
  const html = readSource("app.html");
  assert.ok(!html.includes("queue-dialog"), "队列弹窗应已移除");
  assert.ok(!html.includes("queue-button"), "播放条队列按钮应已移除");
  assert.ok(/id="speed-button"[^>]*class="player-link-button"/.test(html), "速度按钮应为播放条常显样式");
  const menuBlock = html.match(/<details id="player-more-menu"[\s\S]*?<\/details>/)[0];
  assert.ok(!menuBlock.includes("speed-button"), "速度应已移出 ⋮ 菜单");
  assert.ok(menuBlock.includes("download-audio-button"), "下载音频应留在 ⋮ 菜单");
  assert.ok(html.includes('data-route="queue"'), "侧边栏应有我的队列导航项");
  const navOrder = html.match(/data-route="(subscriptions|queue|history)"/g).join(",");
  assert.equal(navOrder, 'data-route="subscriptions",data-route="queue",data-route="history"', "我的队列应在我的订阅与继续收听之间");
});