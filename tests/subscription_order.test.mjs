import assert from "node:assert/strict";
import test from "node:test";
import { appHarness, readSource, settle } from "./app_harness.mjs";

// 订阅排序（2026-12-19，用户定夺）：
//   - 新订阅默认排「我的订阅」列表最下面（subscriptionOrder 表末尾追加）
//   - 退订从顺序表摘除，防残留
//   - 订阅页卡片左键按住拖动重排，整表持久化（set-subscription-order），重启还原

const rssXml = (title, guid, enc) => `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0"><channel><title>${title}</title><lastBuildDate>Wed, 02 Dec 2025 00:00:00 GMT</lastBuildDate>
<item><guid>${guid}</guid><title>${title} EP</title><pubDate>Wed, 02 Dec 2025 00:00:00 GMT</pubDate><enclosure url="${enc}" type="audio/mp4" /></item>
</channel></rss>`;

// 与 queue_ui.test.mjs 同款：载入解析器 + fetch 桩，feed-add 才能真跑通
function withFetchMock(h) {
  h.backend.run(readSource("feed_parser.js").replace(/^export /gm, ""));
  h.backend.run(`
    globalThis.AbortController = class { constructor() { this.signal = {}; } abort() {} };
    globalThis.setTimeout = () => 0;
    globalThis.clearTimeout = () => {};
  `);
  h.backend.sandbox.__feedXmlByUrl = {
    "https://a.com/feed.xml": rssXml("节目A", "eA", "https://m/a.m4a"),
    "https://b.com/feed.xml": rssXml("节目B", "eB", "https://m/b.m4a")
  };
  h.backend.run(`globalThis.fetch = async (url) => {
    const u = String(url?.url ?? url);
    const xml = globalThis.__feedXmlByUrl[u];
    if (!xml) throw new Error("unexpected fetch " + u);
    return { ok: true, status: 200, text: async () => xml };
  };`);
}

const orderOf = (h) => ((h.backend.stored.xyzSettings?.subscriptionOrder) || []).join(",");
const feedUrlsOf = (h) => h.state.subscriptions.map((f) => f.url);

test("新订阅排 subscriptionOrder 末尾：第二个订阅在第一个之后", async () => {
  const h = appHarness();
  withFetchMock(h);
  await h.backend.sandbox.handleMessage({ type: "feed-add", url: "https://a.com/feed.xml" });
  await h.backend.sandbox.handleMessage({ type: "feed-add", url: "https://b.com/feed.xml" });
  assert.equal(orderOf(h), "https://a.com/feed.xml,https://b.com/feed.xml",
    "新订阅应追加到顺序表末尾");
});

test("退订把该订阅从顺序表摘除", async () => {
  const h = appHarness();
  withFetchMock(h);
  await h.backend.sandbox.handleMessage({ type: "feed-add", url: "https://a.com/feed.xml" });
  await h.backend.sandbox.handleMessage({ type: "feed-add", url: "https://b.com/feed.xml" });
  await h.backend.sandbox.handleMessage({ type: "feed-remove", url: "https://a.com/feed.xml" });
  assert.equal(orderOf(h), "https://b.com/feed.xml", "退订的订阅应摘出顺序表");
});

test("拖拽重排：卡片 drop 后本地重排并整表持久化", async () => {
  const h = appHarness();
  withFetchMock(h);
  await h.backend.sandbox.handleMessage({ type: "feed-add", url: "https://a.com/feed.xml" });
  await h.backend.sandbox.handleMessage({ type: "feed-add", url: "https://b.com/feed.xml" });
  h.run("state.route = 'subscriptions'; renderRoute();"); // loadSubscriptions 要 #subscriptions-list 在 DOM 里
  await settle();
  // feed-list 经 async 消息链返回，renderRoute 里的 loadSubscriptions 尚未画完：
  // 数据就绪后显式再拉一次（与页面 ↻ 后的 loadSubscriptions 同路径）
  assert.equal((await h.sandbox.loadSubscriptionFeeds()).length, 2, "两个订阅应已入库");
  await h.sandbox.loadSubscriptions();
  await settle();

  // harness 假 DOM 的 matches() 不支持 [attr] 选择器（既有测试同款限制）：
  // 取全部卡片后按 is-draggable class 过滤
  const cards = h.node("#subscriptions-list").querySelectorAll(".podcast-card")
    .filter((c) => c.classList.contains("is-draggable"));
  assert.equal(cards.length, 2, "订阅页应渲染 2 张可拖卡片");

  const dataTransfer = { effectAllowed: "", dropEffect: "", setData() {}, getData: () => "" };
  const emit = (node, type) => node.emit(type, { target: node, dataTransfer });

  emit(cards[0], "dragstart");            // 左键按住第一张卡
  emit(cards[1], "dragover");             // 拖到第二张卡上
  assert.ok(cards[1].classList.contains("is-drag-over"), "拖过目标卡应给落点提示");
  await emit(cards[1], "drop");           // 松手
  await settle();

  assert.equal(feedUrlsOf(h).join(","), "https://b.com/feed.xml,https://a.com/feed.xml",
    "drop 后本地顺序应交换");
  assert.equal(orderOf(h), "https://b.com/feed.xml,https://a.com/feed.xml",
    "drop 后应整表持久化新顺序");
  assert.equal(h.calls.some((m) => m.type === "set-subscription-order"), true,
    "drop 应发 set-subscription-order 消息");
});

test("重排持久化后重启还原：loadSubscriptionFeeds 按 subscriptionOrder 排序", async () => {
  const h = appHarness();
  withFetchMock(h);
  await h.backend.sandbox.handleMessage({ type: "feed-add", url: "https://a.com/feed.xml" });
  await h.backend.sandbox.handleMessage({ type: "feed-add", url: "https://b.com/feed.xml" });
  await h.backend.sandbox.handleMessage({ type: "set-subscription-order", order: ["https://b.com/feed.xml", "https://a.com/feed.xml"] });
  h.state.settings = await h.backend.sandbox.handleMessage({ type: "get-settings" }); // 模拟重启后重载设置
  // VM-realm 数组与宿主数组原型不同，deepEqual 会误判；join 归一（既有测试同款处理）
  const feeds = await h.sandbox.loadSubscriptionFeeds();
  assert.equal(feeds.map((f) => f.url).join(","), "https://b.com/feed.xml,https://a.com/feed.xml",
    "重启后应按持久化顺序还原");
});

test("发现页/搜索页卡片不带 draggable，只有订阅页可拖", async () => {
  const h = appHarness();
  const plain = h.sandbox.feedCard({ url: "u1", title: "T" }, 0);
  assert.ok(!plain.includes("draggable"), "默认 feedCard 不应可拖");
  const draggable = h.sandbox.feedCard({ url: "u1", title: "T" }, 0, { draggable: true });
  assert.ok(draggable.includes('draggable="true"'), "显式 draggable 应生效");
});
