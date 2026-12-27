import assert from "node:assert/strict";
import test from "node:test";
import {
  discoverKeywords,
  shuffle,
  discoverFromKeywords,
  discoverFromCharts,
  pickHotPicks,
  CHART_URL_TEMPLATE
} from "../feed_discover.js";

// 确定性 rng：固定序列，保证测试可复现
function seededRng(seed = 42) {
  let state = seed;
  return () => {
    state = (state * 1103515245 + 12345) % 2147483648;
    return state / 2147483648;
  };
}

// iTunes Search 返回形 fixture（含小宇宙被白名单拦的 feed）
function searchFixture(names) {
  return {
    resultCount: names.length,
    results: names.map((name, i) => ({
      wrapperType: "track",
      kind: "podcast",
      collectionId: 1000 + i,
      collectionName: name,
      artistName: `主播${i}`,
      feedUrl: i === 0 ? "https://feed.xyzfm.space/xxxx" : `https://feeds.fireside.fm/show${i}/rss`,
      collectionViewUrl: `https://podcasts.apple.com/cn/podcast/id${1000 + i}`
    }))
  };
}

// --- 关键词池 ---
test("discoverKeywords 返回非空且去重", () => {
  const kw = discoverKeywords();
  assert.ok(kw.length >= 5);
  assert.equal(new Set(kw).size, kw.length);
});

// --- shuffle 确定性 ---
test("shuffle 用注入 rng 结果可复现，且不丢元素", () => {
  const items = [1, 2, 3, 4, 5, 6, 7, 8];
  const a = shuffle(items, seededRng(7));
  const b = shuffle(items, seededRng(7));
  assert.deepEqual(a, b, "同种子两次 shuffle 应一致");
  assert.deepEqual([...a].sort(), items, "shuffle 不丢元素");
  assert.notDeepEqual(a, items, "大概率打乱（固定种子下稳定）");
});

// --- 关键词池抓取（多地区店轮转）---
test("discoverFromKeywords 多地区店轮转凑池、去重、标注被拦 feed、按 rng 截取", async () => {
  const fetchJson = async (url) => {
    // 多地区：URL 里 country 是 cn/tw/hk/us/sg 之一
    assert.match(url, /^https:\/\/itunes\.apple\.com\/search\?term=.+&media=podcast&country=(cn|tw|hk|us|sg)&limit=5$/);
    return searchFixture(["节目甲", "节目乙", "节目丙"]);
  };
  const picks = await discoverFromKeywords(fetchJson, {
    keywords: ["播客", "商业", "科技"],
    perKeyword: 5,
    limit: 10,
    rng: seededRng(1)
  });
  assert.ok(picks.length >= 1 && picks.length <= 10);
  const ids = picks.map((p) => p.id);
  assert.equal(new Set(ids).size, ids.length, "跨关键词/地区应按 collectionId 去重");
  const blocked = picks.find((p) => p.blockedFeed);
  assert.ok(blocked, "小宇宙官方 feed 条目应被标注");
  assert.equal(blocked.feedUrl, "", "blocked 条目不返回可用 feedUrl");
  assert.match(blocked.note, /白名单/);
  for (const p of picks) {
    assert.equal(p.source, "itunes-keyword");
    assert.ok(p.name.length > 0);
    assert.ok(["cn", "tw", "hk", "us", "sg"].includes(p.country), "条目应带来源地区");
  }
});

test("discoverFromKeywords 单请求失败静默跳过不阻断", async () => {
  let call = 0;
  const fetchJson = async () => {
    call += 1;
    if (call === 2) throw new Error("HTTP 500");
    return searchFixture(["好节目"]);
  };
  // 默认 5 地区店 × 3 关键词 = 15 次请求；指定单地区保持旧语义
  const picks = await discoverFromKeywords(fetchJson, {
    keywords: ["a", "b", "c"],
    countries: ["cn"],
    rng: seededRng(2)
  });
  assert.ok(picks.length >= 1, "部分失败仍应出结果");
  assert.equal(call, 3, "三个关键词各一次（单地区）");
});

test("discoverFromKeywords 默认轮转 5 个地区店", async () => {
  const seenCountries = new Set();
  const fetchJson = async (url) => {
    const match = url.match(/country=([^&]+)/);
    if (match) seenCountries.add(match[1]);
    return searchFixture(["节目"]);
  };
  await discoverFromKeywords(fetchJson, { keywords: ["播客"], rng: seededRng(3) });
  assert.deepEqual([...seenCountries].sort(), ["cn", "hk", "sg", "tw", "us"], "默认应轮转 5 个地区店");
});

test("discoverFromKeywords 空关键词池抛错", async () => {
  await assert.rejects(
    () => discoverFromKeywords(async () => ({}), { keywords: [] }),
    /关键词池为空/
  );
});

// --- 榜单（实测常态不可用，验证静默降级）---
test("discoverFromCharts 接口 500 时静默返回空数组", async () => {
  const picks = await discoverFromCharts(async () => { throw new Error("HTTP 500"); }, { rng: seededRng(3) });
  assert.deepEqual(picks, [], "榜单失败应降级为空而非抛错");
});

test("discoverFromCharts 正常返回时归一化且不带 feedUrl", async () => {
  const chartFixture = {
    feed: {
      title: "Top Podcasts",
      results: [
        { id: "1709213889", name: "屠龙之术", artistName: "庄明浩", url: "https://podcasts.apple.com/cn/podcast/id1709213889", artworkUrl100: "https://a/100.jpg", genres: [{ name: "Technology" }] },
        { id: "", name: "无效条目" },
        { id: "2", name: "  " }
      ]
    }
  };
  const picks = await discoverFromCharts(async () => chartFixture, { rng: seededRng(4) });
  assert.equal(picks.length, 1, "无效行应被过滤");
  assert.equal(picks[0].name, "屠龙之术");
  assert.equal(picks[0].feedUrl, "", "榜单行无 feedUrl");
  assert.equal(picks[0].appleIdOnly, true);
});

test("CHART_URL_TEMPLATE 拼接合法 URL", () => {
  const url = CHART_URL_TEMPLATE.replace("{store}", encodeURIComponent("cn")).replace("{limit}", 50);
  assert.equal(url, "https://rss.marketingtools.apple.com/api/v2/cn/podcasts/top/50/podcasts.json");
});

// --- 合并挑选 ---
test("pickHotPicks 跨源去重、关键词池优先、随机截取 limit", () => {
  const keywordResults = [
    { id: "k1", name: "关键词节目1", source: "itunes-keyword" },
    { id: "k2", name: "关键词节目2", source: "itunes-keyword" },
    { id: "shared", name: "重名节目", source: "itunes-keyword" }
  ];
  const chartResults = [
    { id: "shared", name: "重名节目", source: "itunes-chart" },
    { id: "c1", name: "榜单节目1", source: "itunes-chart" }
  ];
  const picks = pickHotPicks(keywordResults, chartResults, { limit: 10, rng: seededRng(5) });
  const ids = picks.map((p) => p.id);
  assert.equal(new Set(ids).size, ids.length, "应按 id 去重");
  // 去重后唯一 id：k1/k2/shared（关键词池先到先占）/c1 = 4 个
  assert.deepEqual(new Set(ids), new Set(["k1", "k2", "shared", "c1"]), "合并后应恰为 4 个唯一 id");
  assert.ok(picks.find((p) => p.id === "shared").source === "itunes-keyword", "关键词池条目优先保留");
});

test("pickHotPicks 尊重 limit 截取", () => {
  const big = Array.from({ length: 30 }, (_, i) => ({ id: `x${i}`, name: `节目${i}` }));
  const picks = pickHotPicks(big, [], { limit: 10, rng: seededRng(6) });
  assert.equal(picks.length, 10);
});

test("pickHotPicks 全空时至少返回空数组不抛错", () => {
  const picks = pickHotPicks([], [], { limit: 10 });
  assert.deepEqual(picks, []);
});

// --- 拉黑过滤（为你精选「拉黑」按钮：id/feedUrl 命中即不再出现）---
test("discoverFromKeywords exclude 按 id 过滤且仍能凑满 limit", async () => {
  const fetchJson = async () => searchFixture(["节目甲", "节目乙", "节目丙", "节目丁"]);
  const picks = await discoverFromKeywords(fetchJson, {
    keywords: ["播客"], countries: ["cn"], limit: 2, exclude: ["1000", "1001"], rng: seededRng(9)
  });
  const ids = picks.map((p) => p.id);
  assert.ok(!ids.includes("1000") && !ids.includes("1001"), "黑名单 id 不应出现在结果");
  assert.equal(picks.length, 2, "过滤后仍应凑满 limit");
});

test("discoverFromKeywords exclude 也按 feedUrl 过滤", async () => {
  const fetchJson = async () => searchFixture(["节目甲", "节目乙"]);
  const picks = await discoverFromKeywords(fetchJson, {
    keywords: ["播客"], countries: ["cn"], limit: 5,
    exclude: ["https://feeds.fireside.fm/show1/rss"], rng: seededRng(10)
  });
  assert.ok(picks.every((p) => p.feedUrl !== "https://feeds.fireside.fm/show1/rss"), "黑名单 feedUrl 不应出现在结果");
  assert.ok(picks.length >= 1);
});

test("pickHotPicks exclude 过滤榜单条目（关键词池侧已滤，此处兜底）", () => {
  const keywordResults = [{ id: "k1", name: "关键词节目1", source: "itunes-keyword" }];
  const chartResults = [
    { id: "c1", name: "榜单节目1", source: "itunes-chart" },
    { id: "c2", name: "榜单节目2", source: "itunes-chart", feedUrl: "https://f/2" }
  ];
  const picks = pickHotPicks(keywordResults, chartResults, { limit: 10, exclude: ["c1", "https://f/2"], rng: seededRng(11) });
  assert.deepEqual(new Set(picks.map((p) => p.id)), new Set(["k1"]), "黑名单 id 与 feedUrl 都应被剔除");
});

test("pickHotPicks exclude 全部命中时返回空数组不抛错", () => {
  const picks = pickHotPicks([{ id: "k1", name: "节目" }], [], { limit: 5, exclude: ["k1"] });
  assert.deepEqual(picks, []);
});
