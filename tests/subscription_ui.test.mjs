import assert from "node:assert/strict";
import test from "node:test";
import { appHarness } from "./app_harness.mjs";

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