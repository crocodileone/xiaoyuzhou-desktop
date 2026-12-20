import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_RSSHUB_BASE,
  SEARCH_PORTALS,
  isRssUrl,
  hasMinChineseLength,
  xiaoyuzhouPodcastId,
  xiaoyuzhouPidFromUrl,
  xiaoyuzhouPidFromHtml,
  ximalayaAlbumId,
  isXiaoyuzhouOfficialFeed,
  rsshubPodcastUrl,
  ximalayaAlbumXmlUrl,
  itunesSearch,
  itunesLookup,
  normalizeItunesResults,
  resolveInput
} from "../feed_search.js";

// --- 中文搜索词最少 2 字符 ---
test("hasMinChineseLength 中文播客名至少 2 个中文字符", () => {
  assert.equal(hasMinChineseLength("屠龙之术"), true);
  assert.equal(hasMinChineseLength("屠龙"), true, "恰好 2 个中文字符应通过");
  assert.equal(hasMinChineseLength("屠"), false, "1 个中文字符应拒绝");
  assert.equal(hasMinChineseLength(""), false);
  assert.equal(hasMinChineseLength("   "), false);
  assert.equal(hasMinChineseLength("ab"), false, "无中文不满足（由 URL/ID 分支放行）");
});

// --- 输入识别 ---
test("isRssUrl 识别 .xml/.rss 结尾或带查询参数的 RSS 地址", () => {
  assert.equal(isRssUrl("https://example.com/feed.xml"), true);
  assert.equal(isRssUrl("https://rsshub.bestblogs.dev/xiaoyuzhou/podcast/6507bc165c88d2412626b401"), false, "无扩展名路径不算 RSS URL（小宇宙页由 resolveInput 的 pid 规则转镜像）");
  assert.equal(isRssUrl("https://feeds.fireside.fm/sspai/rss"), true);
  assert.equal(isRssUrl("https://example.com/feed.xml?v=2"), true);
  assert.equal(isRssUrl("屠龙之术"), false);
});

test("resolveInput 对无扩展名的 RSSHub 镜像路径按 RSS 放行", () => {
  // 镜像 feed 地址没有 .xml 扩展名，但用户粘贴它就是要订阅——按 RSS 处理，不再误判为文字搜索
  const result = resolveInput("https://rsshub.bestblogs.dev/xiaoyuzhou/podcast/6507bc165c88d2412626b401");
  assert.equal(result.kind, "rss");
  assert.equal(result.feedUrl, "https://rsshub.bestblogs.dev/xiaoyuzhou/podcast/6507bc165c88d2412626b401");
});

test("resolveInput 把小宇宙节目页转 RSSHub 镜像", () => {
  const result = resolveInput("https://www.xiaoyuzhoufm.com/podcast/6507bc165c88d2412626b401");
  assert.equal(result.kind, "rsshub");
  assert.equal(result.feedUrl, `${DEFAULT_RSSHUB_BASE}/xiaoyuzhou/podcast/6507bc165c88d2412626b401`);
});

test("resolveInput 把喜马拉雅专辑页转官方 .xml", () => {
  const result = resolveInput("https://www.ximalaya.com/album/12345678");
  assert.equal(result.kind, "ximalaya");
  assert.equal(result.feedUrl, "https://www.ximalaya.com/album/12345678.xml");
});

test("resolveInput 对纯 RSS 地址直接放行", () => {
  const result = resolveInput("https://www.ximalaya.com/album/12345678.xml");
  assert.equal(result.kind, "rss");
  assert.equal(result.feedUrl, "https://www.ximalaya.com/album/12345678.xml");
});

test("resolveInput 对纯文字标记为待搜索", () => {
  const result = resolveInput("屠龙之术");
  assert.equal(result.kind, "text");
});

test("resolveInput 对小宇宙非节目页链接报明确错误（2026-12-20 日谈公园订阅误报案例）", () => {
  // 单集页：提取不出节目 pid，引导用户改粘节目主页，而不是掉进 iTunes 空搜报误导错误
  assert.throws(() => resolveInput("https://www.xiaoyuzhoufm.com/episode/6b15ac0b1cf81347ed84ce50"), /节目的主页/);
  // 专题页（podcast-topic 不满足 /podcast/ 规则；684a652 含非法 hex 字符 g，不满足 24 位 hex）
  assert.throws(() => resolveInput("https://www.xiaoyuzhoufm.com/podcast-topic/684a652g7297f56ab7f1f29"), /节目的主页/);
  // 节目页不受影响，仍正常转镜像
  const result = resolveInput("https://www.xiaoyuzhoufm.com/podcast/5e280faa418a84a0461f9ad8");
  assert.equal(result.kind, "rsshub");
  assert.equal(result.feedUrl, `${DEFAULT_RSSHUB_BASE}/xiaoyuzhou/podcast/5e280faa418a84a0461f9ad8`);
});

test("resolveInput 拒绝空输入", () => {
  assert.throws(() => resolveInput(""), /不能为空/);
  assert.throws(() => resolveInput("   "), /不能为空/);
});

// --- ID 提取与校验 ---
test("xiaoyuzhouPodcastId 只认 24 位十六进制", () => {
  assert.equal(xiaoyuzhouPodcastId("https://www.xiaoyuzhoufm.com/podcast/6507bc165c88d2412626b401"), "6507bc165c88d2412626b401");
  assert.equal(xiaoyuzhouPodcastId("https://www.xiaoyuzhoufm.com/episode/6b15ac0b1cf81347ed84ce50"), null, "episode 链接不是 podcast id");
  assert.equal(xiaoyuzhouPodcastId("https://example.com/podcast/zzz"), null);
});

test("xiaoyuzhouPidFromUrl 同时认 podcast 与 episode 链接", async () => {
  const mod = await import("../feed_search.js");
  assert.equal(mod.xiaoyuzhouPidFromUrl("https://www.xiaoyuzhoufm.com/podcast/6507bc165c88d2412626b401"), "6507bc165c88d2412626b401");
  assert.equal(mod.xiaoyuzhouPidFromUrl("https://www.xiaoyuzhoufm.com/episode/6b15ac0b1cf81347ed84ce50"), "6b15ac0b1cf81347ed84ce50");
});

test("xiaoyuzhouPidFromHtml 从 Apple 播客页 HTML 提取小宇宙 pid", () => {
  // 实测形态：页内同时含 xiaoyuzhoufm.com/podcast/<pid> 内链与 __NEXT_DATA__ 的 "pid"
  const withLink = '<a href="https://www.xiaoyuzhoufm.com/podcast/6507bc165c88d2412626b401">小宇宙</a>';
  assert.equal(xiaoyuzhouPidFromHtml(withLink), "6507bc165c88d2412626b401");
  const withNextData = '<script>{"pid":"6507bc165c88d2412626b401"}</script>';
  assert.equal(xiaoyuzhouPidFromHtml(withNextData), "6507bc165c88d2412626b401");
  assert.equal(xiaoyuzhouPidFromHtml("<html>没有 pid</html>"), null);
  assert.equal(xiaoyuzhouPidFromHtml(""), null);
});

test("ximalayaAlbumId 只认纯数字专辑 ID", () => {
  assert.equal(ximalayaAlbumId("https://www.ximalaya.com/album/12345678"), "12345678");
  assert.equal(ximalayaAlbumId("https://www.ximalaya.com/album/abc"), null);
});

test("rsshubPodcastUrl 拒绝非法 pid", () => {
  assert.throws(() => rsshubPodcastUrl("zzz"), /节目 ID 无效/);
  assert.throws(() => rsshubPodcastUrl(""), /节目 ID 无效/);
  assert.equal(
    rsshubPodcastUrl("6507bc165c88d2412626b401", "https://my-rsshub.example.com/"),
    "https://my-rsshub.example.com/xiaoyuzhou/podcast/6507bc165c88d2412626b401",
    "自定义镜像基址应去掉尾部斜杠"
  );
});

test("ximalayaAlbumXmlUrl 拒绝非法专辑 ID", () => {
  assert.throws(() => ximalayaAlbumXmlUrl("abc"), /专辑 ID 无效/);
});

// --- 小宇宙官方 feed 白名单识别 ---
test("isXiaoyuzhouOfficialFeed 识别 feed.xyzfm.space 地址", () => {
  assert.equal(isXiaoyuzhouOfficialFeed("https://feed.xyzfm.space/834hyx3v9k74"), true);
  assert.equal(isXiaoyuzhouOfficialFeed("https://media.xyzcdn.net/x.m4a"), false);
});

// --- iTunes 结果归一化（fixture：屠龙之术真实返回形）---
const ITUNES_FIXTURE = {
  resultCount: 2,
  results: [
    {
      wrapperType: "track",
      kind: "podcast",
      collectionId: 1709213889,
      collectionName: "屠龙之术",
      artistName: "庄明浩",
      feedUrl: "https://feed.xyzfm.space/834hyx3v9k74",
      collectionViewUrl: "https://podcasts.apple.com/cn/podcast/id1709213889"
    },
    {
      wrapperType: "track",
      kind: "podcast",
      collectionId: 1111778776,
      collectionName: "某某独立播客",
      artistName: "某人",
      feedUrl: "https://feeds.fireside.fm/example/rss",
      collectionViewUrl: "https://podcasts.apple.com/cn/podcast/id1111778776"
    },
    { wrapperType: "track", kind: "song", collectionName: "非播客条目" }
  ]
};

test("normalizeItunesResults 过滤非播客、标注被白名单拦的小宇宙 feed", () => {
  const results = normalizeItunesResults(ITUNES_FIXTURE);
  assert.equal(results.length, 2, "非播客条目应被过滤");
  const [tulong, independent] = results;
  assert.equal(tulong.name, "屠龙之术");
  assert.equal(tulong.blockedFeed, true, "小宇宙官方 feed 应标注 blocked");
  assert.equal(tulong.feedUrl, "", "blocked 时不返回可用 feedUrl");
  assert.match(tulong.note, /白名单/);
  assert.equal(independent.blockedFeed, false);
  assert.equal(independent.feedUrl, "https://feeds.fireside.fm/example/rss");
  assert.equal(independent.note, "");
});

test("normalizeItunesResults 对空/畸形返回不抛错", () => {
  assert.deepEqual(normalizeItunesResults({}), []);
  assert.deepEqual(normalizeItunesResults(null), []);
  assert.deepEqual(normalizeItunesResults({ results: [null, {}] }), []);
});

// --- iTunes 搜索/反查（fetchJson 注入）---
test("itunesSearch 拼接正确请求并归一化", async () => {
  let capturedUrl = "";
  const fetchJson = async (url) => { capturedUrl = url; return ITUNES_FIXTURE; };
  const results = await itunesSearch("屠龙之术", fetchJson);
  assert.match(capturedUrl, /^https:\/\/itunes\.apple\.com\/search\?term=%E5%B1%A0%E9%BE%99%E4%B9%8B%E6%9C%AF&media=podcast&country=cn&limit=10$/);
  assert.equal(results.length, 2);
  assert.equal(results[0].source, "itunes");
});

test("itunesSearch 拒绝空搜索词", async () => {
  await assert.rejects(() => itunesSearch("  ", async () => ({})), /搜索词不能为空/);
});

test("itunesLookup 只认纯数字 Apple ID", async () => {
  let capturedUrl = "";
  const fetchJson = async (url) => { capturedUrl = url; return ITUNES_FIXTURE; };
  await itunesLookup("1709213889", fetchJson);
  assert.equal(capturedUrl, "https://itunes.apple.com/lookup?id=1709213889&country=cn");
  await assert.rejects(() => itunesLookup("abc", async () => ({})), /纯数字/);
});

// --- 人工查找入口目录 ---
test("SEARCH_PORTALS 覆盖四个入口且 URL 合法", () => {
  const ids = SEARCH_PORTALS.map((p) => p.id);
  assert.deepEqual(ids.sort(), ["getpodcast", "neodb", "rsshub-radar", "xyz2rss"]);
  for (const portal of SEARCH_PORTALS) {
    assert.match(portal.url, /^https:\/\//, `${portal.id} URL 应为 https`);
    assert.ok(portal.label.length > 5, `${portal.id} 缺少说明`);
  }
});
