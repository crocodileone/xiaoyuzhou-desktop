import assert from "node:assert/strict";
import test from "node:test";
import { appHarness, settle } from "./app_harness.mjs";

// 订阅页交互：卡片整体可点进单集列表（与 .podcast-card 的 cursor:pointer、单集行 browseEpisode 一致）。
// 回归：此前只有「查看单集」按钮生效，点封面/标题（看似可点）无反应。

// 备份数据收集（collectBackupData）：字段完整性 + 不含 Key 明文。
// 恢复依赖收集齐全，漏字段则恢复后数据静默缺失。
test("collectBackupData 收全订阅/设置/历史/拉黑/队列/进度/总结记录且不含 Key", async () => {
  const h = appHarness();
  // 预置各类数据
  h.backend.stored.xyzFeeds = {
    "https://a.com/feed.xml": { url: "https://a.com/feed.xml", title: "大内密谈", episodes: [{ eid: "e1" }] }
  };
  h.backend.stored.xyzSettings = { volume: 1, asrProvider: "qwen" };
  h.backend.stored.xyzSummaryHistory = { e1: { markdown: "# 总结", createdAt: "2026-12-25T00:00:00Z" } };
  h.storage.xyzListenHistory = JSON.stringify([{ eid: "e1", playedAt: "2026-12-25T00:00:00Z" }]);
  h.storage.xyzBlockedDiscover = JSON.stringify(["b1", "https://a.com/b1.xml"]);
  h.storage.xyzPlaybackQueue = JSON.stringify([{ eid: "q1" }]);
  h.storage.xyzAutoAdvance = JSON.stringify(false);
  h.storage["xyzPlaybackPosition:e1"] = JSON.stringify(120);
  h.storage.xyzLastEpisode = JSON.stringify({ eid: "e1", feedUrl: "https://a.com/feed.xml" });

  const data = await h.sandbox.collectBackupData();
  assert.equal(data.feeds.length, 1, "应导出 1 个订阅");
  assert.equal(data.feeds[0].url, "https://a.com/feed.xml");
  assert.ok(!("episodes" in data.feeds[0]), "导出订阅不含单集（恢复后联网刷新）");
  assert.equal(data.settings.volume, 1, "应含设置");
  assert.equal(data.listenHistory.length, 1, "应含收听历史");
  assert.deepEqual(data.blockedDiscover, ["b1", "https://a.com/b1.xml"], "应含拉黑名单");
  assert.equal(data.queue.length, 1, "应含队列");
  assert.equal(data.autoAdvance, false, "应含自动续播开关");
  assert.equal(data.positions.e1, 120, "应含播放进度");
  assert.equal(data.lastEpisode.eid, "e1", "应含上次播放");
  assert.ok(data.summaryHistory.e1, "应含 AI 总结记录");
  // 不含 Key 明文
  assert.ok(!JSON.stringify(data).match(/apiKey|api_key|secret|token/i), "备份数据不得含 Key 明文");
});

test("订阅卡片点封面进单集列表（openFeed）", async () => {
  const h = appHarness();
  let opened = null;
  h.sandbox.openFeed = (feed) => { opened = feed; };
  const holder = h.sandbox.document.createElement("div");
  holder.innerHTML = h.sandbox.feedCard({ url: "u1", title: "大内密谈", image: "https://x/c.jpg", episodeCount: 1374 }, 0);
  h.sandbox.bindFeedCards(holder, [{ url: "u1", title: "大内密谈" }]);
  await holder.querySelector(".cover").click();
  assert.equal(opened?.url, "u1", "点封面应 openFeed 该订阅");
});

test("发现页卡片点封面进节目页（openPodcast），按钮不误触", async () => {
  const h = appHarness();
  const opened = [];
  h.sandbox.openPodcast = (item) => { opened.push(item); };
  h.state.subscribedFeedUrls.add("https://a.com/feed.xml");
  const holder = h.sandbox.document.createElement("div");
  holder.innerHTML = h.sandbox.discoverCard({
    id: "123456", name: "发现节目", artist: "主播", feedUrl: "https://a.com/feed.xml",
    appleUrl: "https://podcasts.apple.com/id123456", image: "https://x/c.jpg"
  }, 0);
  h.sandbox.bindDiscoverCards(holder, [{
    id: "123456", name: "发现节目", feedUrl: "https://a.com/feed.xml"
  }]);
  await holder.querySelector(".cover").click();
  assert.equal(opened.length, 1, "点封面应 openPodcast 该节目");
  assert.equal(opened[0].name, "发现节目");
  // 点「订阅」按钮：只走按钮自己的处理，不得再触发卡片级导航
  await holder.querySelector('[data-discover-action="subscribe"]').click();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(opened.length, 1, "点订阅按钮不应触发卡片级 openPodcast");
});

// 为你精选「拉黑」按钮（2026-12-25 用户定夺）：点击后入 localStorage 黑名单、
// 该卡片即时移除、后续 feed-discover 请求携带 exclude（后台据此剔除）。
test("发现页拉黑：入黑名单、卡片移除、下次请求带 exclude", async () => {
  const h = appHarness();
  const picks = [
    { id: "b1", name: "拉黑节目", feedUrl: "https://a.com/b1.xml" },
    { id: "b2", name: "留下节目", feedUrl: "https://a.com/b2.xml" }
  ];
  const holder = h.sandbox.document.createElement("div");
  holder.innerHTML = h.sandbox.discoverCard(picks[0], 0) + h.sandbox.discoverCard(picks[1], 1);
  h.sandbox.bindDiscoverCards(holder, picks);
  assert.ok(holder.querySelector('[data-discover-action="block"]'), "卡片应有拉黑按钮");

  await holder.querySelector('[data-discover-action="block"]').click();
  await settle();

  assert.ok(h.state.blockedDiscover.has("b1") && h.state.blockedDiscover.has("https://a.com/b1.xml"),
    "id 与 feedUrl 都应入黑名单");
  assert.deepEqual(JSON.parse(h.storage.xyzBlockedDiscover).sort(),
    ["b1", "https://a.com/b1.xml"], "黑名单应持久化到 localStorage");
  assert.ok(!holder.querySelector('[data-index="0"]'), "被拉黑卡片应即时移除");
  assert.equal(holder.querySelectorAll(".podcast-card").length, 1, "剩余卡片保留");
  assert.ok(h.node("#toast").textContent.includes("拉黑"), "应有 toast 提示");

  // 重渲后剩余卡片 index 重排且仍可交互（点它不再误指被拉黑节目）
  h.run("loadBlockedDiscover()");
  assert.ok(h.state.blockedDiscover.has("b1"), "loadBlockedDiscover 应能从存储回填");
});

test("发现页拉黑后 loadDiscovery 请求携带 exclude 且过滤命中条目", async () => {
  const h = appHarness();
  h.state.blockedDiscover = new Set(["blocked-id"]);
  // 直接驱动 loadDiscovery：renderDiscoverPage 还依赖 #refresh-discover（harness 文档没有该节点），
  // 与既有测试直接调 sandbox 函数的风格一致
  h.backend.run(`
    handleMessage = async (message) => {
      if (message.type === "feed-discover") {
        return { picks: [{ id: "blocked-id", name: "已拉黑" }, { id: "ok-id", name: "正常节目" }] };
      }
      throw new Error("unexpected: " + message.type);
    };
  `);
  const holder = h.sandbox.document.createElement("div");
  holder.id = "discover-feed";
  h.node("#page-content").appendChild(holder);
  h.run("loadDiscovery()");
  await settle();
  const call = h.calls.find((entry) => entry.type === "feed-discover");
  assert.ok(call, "应发起 feed-discover 请求");
  assert.deepEqual([...call.exclude], ["blocked-id"], "请求应携带拉黑名单");
  const cards = holder.querySelectorAll(".podcast-card");
  assert.equal(cards.length, 1, "后台漏滤时前端也应双保险过滤");
  assert.ok(holder.innerHTML.includes("正常节目"));
});

// 已订阅节目不再出现在为你精选（2026-12-27 用户定夺）：请求 exclude 带上订阅 feedUrl，
// 后台漏滤时前端双保险不上屏。
test("发现页已订阅节目不上屏：exclude 带订阅 feedUrl 且双保险过滤", async () => {
  const h = appHarness();
  h.state.subscribedFeedUrls.add("https://a.com/sub.xml");
  h.backend.run(`
    handleMessage = async (message) => {
      if (message.type === "feed-discover") {
        return { picks: [
          { id: "s1", name: "已订阅节目", feedUrl: "https://a.com/sub.xml" },
          { id: "n1", name: "未订阅节目", feedUrl: "https://a.com/new.xml" }
        ] };
      }
      throw new Error("unexpected: " + message.type);
    };
  `);
  const holder = h.sandbox.document.createElement("div");
  holder.id = "discover-feed";
  h.node("#page-content").appendChild(holder);
  h.run("loadDiscovery()");
  await settle();
  const call = h.calls.find((entry) => entry.type === "feed-discover");
  assert.ok(call, "应发起 feed-discover 请求");
  assert.deepEqual([...call.exclude], ["https://a.com/sub.xml"], "请求 exclude 应携带已订阅 feedUrl");
  const cards = holder.querySelectorAll(".podcast-card");
  assert.equal(cards.length, 1, "后台漏滤时已订阅条目也应被前端过滤");
  assert.ok(holder.innerHTML.includes("未订阅节目"));
});

test("播放器条封面/名称点击：播放中进当前单集 episode notes，没在播跳我的订阅", async () => {
  const h = appHarness();
  const ep = { feedUrl: "https://a.com/feed.xml", eid: "e1", title: "EP", media: { source: { url: "https://a.com/x.m4a" } } };
  h.state.current = ep;
  await h.node(".now-playing").click();
  await settle();
  assert.equal(h.state.episodeView?.episode, ep, "播放中点击应进当前单集 episode notes");
  assert.equal(h.state.route, "discover", "episode notes 不应改动路由");
  h.state.current = null;
  await h.node(".now-playing").click();
  await settle();
  assert.equal(h.state.route, "subscriptions", "没在播点击应跳转我的订阅路由");
});

// 播放条进单集页的返回键（2026-12-17，用户定夺）：改进该节目归档页，而非来源路由页。
// harness 不跑完整 init()（返回键监听在 init 里接），与既有测试风格一致直接驱动 closeEpisode()。
test("播放条进单集页后返回：进该节目归档页而非来源路由页", async () => {
  const h = appHarness();
  h.backend.stored.xyzFeeds = { "https://a.com/feed.xml": { url: "https://a.com/feed.xml", title: "T", episodes: [] } };
  h.state.subscriptions = [{ url: "https://a.com/feed.xml", title: "T" }];
  const ep = { feedUrl: "https://a.com/feed.xml", eid: "e1", title: "EP", media: { source: { url: "https://a.com/x.m4a" } } };
  h.state.current = ep;
  await h.node(".now-playing").click();
  await settle();
  assert.equal(h.state.episodeView?.episode, ep, "前置：播放条点击应进 episode notes");
  h.run("closeEpisode()");
  await settle();
  assert.equal(h.state.episodeView, null, "返回后应离开 episode notes");
  assert.equal(h.state.podcastView?.feed?.url, "https://a.com/feed.xml", "返回应进该节目归档页");
});

// 返回归档页定位（2026-12-17，用户定夺）：从播放条单集页返回时，归档页应停在
// 当前单集所在年份页（而非默认最新年份），并滚动到该单集行。
test("播放条进单集页返回：归档页定位到当前单集所在年份而非最新年份", async () => {
  const h = appHarness();
  // 两个年份：2025（最新）与 2023（目标单集所在年）
  const eps = [
    { id: "new1", title: "2025 新集", pubDate: "Mon, 01 Dec 2025 00:00:00 GMT", media: { source: { url: "https://m/n1.m4a" } } },
    { id: "old1", title: "2023 旧集", pubDate: "Wed, 03 May 2023 00:00:00 GMT", media: { source: { url: "https://m/o1.m4a" } } }
  ];
  h.backend.stored.xyzFeeds = { "https://a.com/feed.xml": { url: "https://a.com/feed.xml", title: "T", episodes: eps } };
  h.state.subscriptions = [{ url: "https://a.com/feed.xml", title: "T" }];
  // 当前播放的是 2023 年的旧集
  const ep = { feedUrl: "https://a.com/feed.xml", eid: "old1", title: "2023 旧集", pubDate: eps[1].pubDate, media: eps[1].media };
  h.state.current = ep;
  await h.node(".now-playing").click();
  await settle();
  h.run("closeEpisode()");
  await settle();
  assert.equal(h.state.podcastView?.feed?.url, "https://a.com/feed.xml", "前置：应进归档页");
  assert.equal(h.state.podcastView?.year, "2023", "年份页应定位到当前单集所在年（2023），而非最新（2025）");
  assert.equal(h.state.podcastView?.targetEid, "old1", "targetEid 应传入并保留");
});

test("播放条进单集页返回：订阅未加载先按需拉取再进归档页", async () => {
  const h = appHarness();
  h.backend.stored.xyzFeeds = { "https://a.com/feed.xml": { url: "https://a.com/feed.xml", title: "T", episodes: [] } };
  h.state.subscriptions = [];
  const ep = { feedUrl: "https://a.com/feed.xml", eid: "e1", title: "EP", media: { source: { url: "https://a.com/x.m4a" } } };
  h.state.current = ep;
  await h.node(".now-playing").click();
  await settle();
  h.run("closeEpisode()");
  await settle();
  assert.equal(h.state.episodeView, null, "按需拉取完成后应离开 episode notes");
  assert.equal(h.state.podcastView?.feed?.url, "https://a.com/feed.xml", "按需拉订阅后返回也应进归档页");
});

// 回归（2026-12-17 用户实测）：浏览器重启恢复/旧队列条目的快照无 feedUrl，
// 直接匹配落空 → 曾退回订阅页；现按单集 ID 反查（episode-locate）进归档页。
test("播放条进单集页返回：旧版快照无 feedUrl 按单集 ID 反查进归档页", async () => {
  const h = appHarness();
  h.backend.stored.xyzFeeds = { "https://a.com/feed.xml": { url: "https://a.com/feed.xml", title: "T", episodes: [{ id: "e1", title: "EP1" }] } };
  h.state.subscriptions = [{ url: "https://a.com/feed.xml", title: "T" }];
  // 旧版快照形态：无 feedUrl 字段
  const snap = { type: "EPISODE", eid: "e1", title: "EP", podcast: { pid: "p", title: "T" }, media: { source: { url: "https://a.com/x.m4a" } } };
  h.state.current = snap;
  await h.node(".now-playing").click();
  await settle();
  assert.equal(h.state.episodeView?.episode, snap, "前置：播放条点击应进 episode notes");
  h.run("closeEpisode()");
  await settle();
  assert.equal(h.state.episodeView, null, "返回后应离开 episode notes");
  assert.equal(h.state.podcastView?.feed?.url, "https://a.com/feed.xml", "反查订阅后应进归档页");
});

test("播放条进单集页返回：未订阅的节目退回来源路由页", async () => {
  const h = appHarness();
  h.state.subscriptions = [{ url: "https://other.com/feed.xml", title: "O" }];
  h.state.route = "history";
  const ep = { feedUrl: "https://unknown.com/feed.xml", eid: "e1", title: "EP", media: { source: { url: "https://a.com/x.m4a" } } };
  h.state.current = ep;
  await h.node(".now-playing").click();
  await settle();
  h.run("closeEpisode()");
  await settle();
  assert.equal(h.state.episodeView, null, "返回后应离开 episode notes");
  assert.equal(h.state.podcastView, null, "找不到订阅不应进归档页");
  assert.equal(h.state.route, "history", "应退回来源路由页");
});

test("单集页封面点击进当前节目单集列表", async () => {
  const h = appHarness();
  h.state.subscriptions = [{ url: "https://a.com/feed.xml", title: "T" }];
  const ep = { feedUrl: "https://a.com/feed.xml", title: "EP", eid: "e1", media: { source: { url: "https://a.com/x.m4a" } } };
  h.state.episodeView = { episode: ep, loading: false, error: "" };
  h.run("renderRoute()");
  await h.node(".episode-content-cover").click();
  await settle();
  assert.equal(h.state.podcastView?.feed?.url, "https://a.com/feed.xml", "单集页封面点击应 openFeed 当前节目");
});

test("openPodcast 订阅列表未加载时按需拉取后再 openFeed", async () => {
  const h = appHarness();
  h.state.subscriptions = [];
  h.backend.stored.xyzFeeds = { "https://a.com/feed.xml": { url: "https://a.com/feed.xml", title: "T", episodes: [] } };
  h.state.current = { feedUrl: "https://a.com/feed.xml", title: "EP" };
  await h.sandbox.openPodcast(h.state.current);
  await settle();
  assert.equal(h.state.podcastView?.feed?.url, "https://a.com/feed.xml", "按需拉订阅列表后应 openFeed");
});

test("我的订阅页刷新全部按钮：不带 url 调 feed-refresh 并重载列表", async () => {
  const h = appHarness();
  h.run("state.route = 'subscriptions'; renderRoute();");
  assert.ok(h.node("#refresh-all-feeds"), "应有刷新全部按钮");
  await h.node("#refresh-all-feeds").click();
  await settle();
  const refreshMsg = h.calls.find((m) => m.type === "feed-refresh");
  assert.ok(refreshMsg, "点击应发 feed-refresh");
  assert.equal(refreshMsg.url, undefined, "刷新全部不应带 url（刷全部）");
});

test("openFeed 点击订阅时后台刷新该订阅数据", async () => {
  const h = appHarness();
  h.backend.stored.xyzFeeds = { "https://a.com/feed.xml": { url: "https://a.com/feed.xml", title: "T", episodes: [{ id: "e1", title: "EP1" }] } };
  const feed = { url: "https://a.com/feed.xml", title: "T", image: "" };
  h.sandbox.openFeed(feed);
  await settle();
  assert.equal(h.state.podcastView?.episodes?.length, 1, "首屏应显示存储单集");
  const refreshMsg = h.calls.find((m) => m.type === "feed-refresh" && m.url === "https://a.com/feed.xml");
  assert.ok(refreshMsg, "openFeed 应后台刷新该订阅");
});

// 节目页年份归档（2026-12-10，用户定夺）：全部单集按发布年份分组；
// 标题栏三格导航 ◀｜前一年｜再前一年｜▶——最左页 ◀ 禁用、最右页 ▶ 禁用，每页恒显三个年份。

function yearEpisodes(idPrefix, year) {
  return [0, 1].map((i) => ({
    id: `${idPrefix}-${i}`, title: `${year}-${i}`,
    pubDate: new Date(Date.UTC(year, 4, 1 + i)).toUTCString(),
    media: { source: { url: `https://m/${idPrefix}-${i}.m4a` } }
  }));
}

function podcastHarness(years) {
  const h = appHarness();
  const episodes = years.flatMap((year, yi) => yearEpisodes(`e${yi}`, year));
  h.backend.stored.xyzFeeds = { "https://a.com/feed.xml": { url: "https://a.com/feed.xml", title: "T", episodes } };
  h.sandbox.openFeed({ url: "https://a.com/feed.xml", title: "T", image: "" });
  return { h, episodes };
}

// VM 里 querySelectorAll 返回 VM-realm 数组，deepEqual 会因原型不同误判；join 归一到宿主字符串再比
const yearNavTexts = (h) => h.node("#podcast-year-nav").querySelectorAll(".year-button").map((b) => b.textContent).join(",");

test("年份导航：默认最新年份，◀ 禁用、▶ 可用，恒显三个年份", async () => {
  const { h } = podcastHarness([2026, 2025, 2024, 2023]);
  await settle();
  assert.equal(h.state.podcastView.year, "2026", "默认应停在最新有单集的年份");
  assert.equal(yearNavTexts(h), "—,2026,2025", "应恒显三个年份格（无更近一年显占位）");
  assert.equal(h.node("#podcast-year-prev").disabled, true, "最新年份页 ◀ 应禁用");
  assert.equal(h.node("#podcast-year-next").disabled, false, "有更早年份 ▶ 应可用");
  assert.equal(h.node("#podcast-episodes").querySelectorAll(".podcast-episode-row").length, 2, "只渲染当前年份的单集");
});

test("年份翻页：▶ 到再前一年，◀ 回后一年，两端正确禁用", async () => {
  const { h } = podcastHarness([2026, 2025, 2024, 2023]);
  await settle();
  await h.node("#podcast-year-next").click();
  assert.equal(h.state.podcastView.year, "2025", "▶ 应翻到前一年");
  assert.equal(yearNavTexts(h), "2026,2025,2024", "中间页应显示相邻两个年份");
  assert.equal(h.node("#podcast-year-prev").disabled, false, "中间页 ◀ 应可用");
  await h.node("#podcast-year-next").click();
  assert.equal(h.state.podcastView.year, "2024", "再 ▶ 应到再前一年");
  assert.equal(yearNavTexts(h), "2025,2024,2023");
  await h.node("#podcast-year-prev").click();
  assert.equal(h.state.podcastView.year, "2025", "◀ 应回后一年");
  await h.node("#podcast-year-prev").click();
  assert.equal(h.state.podcastView.year, "2026", "◀ 应回到最新年份");
  assert.equal(h.node("#podcast-year-prev").disabled, true, "回到最新年份 ◀ 应禁用");
});

test("最左页（最早年份）▶ 禁用；点中间年份格可直接跳转", async () => {
  const { h } = podcastHarness([2026, 2025, 2024]);
  await settle();
  await h.node("#podcast-year-next").click();
  await h.node("#podcast-year-next").click();
  assert.equal(h.state.podcastView.year, "2024", "连按 ▶ 到最早年份");
  assert.equal(h.node("#podcast-year-next").disabled, true, "最早年份页 ▶ 应禁用");
  assert.equal(yearNavTexts(h), "2025,2024,—");
  // harness 的属性选择器不支持带引号的负值（[data-year-offset="-1"]），改用 dataset 过滤拿按钮
  const newerBtn = h.node("#podcast-year-nav").querySelectorAll(".year-button").find((b) => b.dataset.yearOffset === "-1");
  await newerBtn.click();
  assert.equal(h.state.podcastView.year, "2025", "点前一年格应跳回 2025");
});

test("单集年份解析：podcastEpisodeYears 降序去重、无年份不参与", () => {
  const h = appHarness();
  // VM 里返回的是 VM-realm 数组，deepStrictEqual 会因原型不同而误判；用 join 归一到宿主字符串再比
  const years = h.sandbox.podcastEpisodeYears([
    { pubDate: "Mon, 01 Dec 2025 00:00:00 GMT" },
    { publishedAt: "2024-03-01T00:00:00.000Z" },
    { pubDate: "Mon, 01 Dec 2025 08:00:00 GMT" },
    { title: "无日期单集" },
    { createdAt: "not-a-date" }
  ]);
  assert.equal(years.join(","), "2025,2024", "应降序去重，且忽略无年份/坏日期");
  assert.equal(h.sandbox.podcastEpisodeYears([]).join(","), "", "空列表应返回空数组");
});
