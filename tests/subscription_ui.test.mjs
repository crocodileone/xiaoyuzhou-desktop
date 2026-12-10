import assert from "node:assert/strict";
import test from "node:test";
import { appHarness, settle } from "./app_harness.mjs";

// 订阅页交互：卡片整体可点进单集列表（与 .podcast-card 的 cursor:pointer、单集行 browseEpisode 一致）。
// 回归：此前只有「查看单集」按钮生效，点封面/标题（看似可点）无反应。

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
