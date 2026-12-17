import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  decodeEntities,
  parseDuration,
  formatDuration,
  stripHtml,
  normalizeEpisode,
  parseFeed,
  simpleParseXml,
  mergeEpisodes
} from "../feed_parser.js";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const FIXTURE_PATH = path.join(projectRoot, "tests", "fixtures", "tulongzhi-feed.xml");
const FEED_URL = "https://rsshub.bestblogs.dev/xiaoyuzhou/podcast/6507bc165c88d2412626b401";

// --- 测试用极简 XML 解析器（Node 无 DOMParser；只支持 fixture 用到的标签形态） ---
function makeNode(tagName, attrs, children, text) {
  return {
    tagName,
    attributes: attrs || {},
    children: children || [],
    _text: text || "",
    getAttribute(name) { return this.attributes[name] ?? null; },
    get textContent() {
      if (this.children.length) return this.children.map((child) => child.textContent).join("");
      return this._text;
    },
    getElementsByTagName(name) {
      const local = name.split(":").pop();
      const results = [];
      const walk = (node) => {
        for (const child of node.children || []) {
          if (child.tagName.split(":").pop() === local) results.push(child);
          walk(child);
        }
      };
      walk(this);
      return results;
    }
  };
}

function parseSimpleXml(xml) {
  // 去声明与注释；标签名允许冒号（itunes:duration / atom:link）
  const cleaned = xml.replace(/<\?[\s\S]*?\?>|<!--[\s\S]*?-->/g, "");
  const tagRe = /<\/\s*([a-zA-Z][^\s>]*)\s*>|<([a-zA-Z][^\s/>]*)((?:\s+[^\s/>="]+(?:\s*=\s*"[^"]*")?)*)\s*(\/?)>|([^<]+)/g;
  const root = makeNode("#root", {}, [], "");
  const stack = [root];
  let match;
  while ((match = tagRe.exec(cleaned)) !== null) {
    const [full, closeName, tagName, attrText, selfClose, textChunk] = match;
    if (closeName !== undefined) {
      // 闭合标签：弹栈到最近同名标签（容错未闭合情况）
      for (let i = stack.length - 1; i > 0; i--) {
        if (stack[i].tagName === closeName) { stack.length = i; break; }
      }
      continue;
    }
    if (textChunk !== undefined) {
      const trimmed = textChunk.trim();
      if (trimmed) stack[stack.length - 1]._text += decodeEntities(trimmed);
      continue;
    }
    const attrs = {};
    if (attrText) {
      const attrRe = /([^\s=]+)\s*=\s*"([^"]*)"/g;
      let attrMatch;
      while ((attrMatch = attrRe.exec(attrText)) !== null) attrs[attrMatch[1]] = attrMatch[2];
    }
    const node = makeNode(tagName, attrs, [], "");
    stack[stack.length - 1].children.push(node);
    if (!selfClose) stack.push(node);
  }
  return root;
}

// --- 实体解码 ---
test("decodeEntities 处理命名实体与数字实体", () => {
  assert.equal(decodeEntities("&lt;img src=&quot;x&quot;&gt;"), '<img src="x">');
  assert.equal(decodeEntities("I&#39;m Back"), "I'm Back");
  assert.equal(decodeEntities("a &amp; b"), "a & b");
  assert.equal(decodeEntities("&#39;"), "'");
  assert.equal(decodeEntities("unknown&xyz;保留"), "unknown&xyz;保留");
});

// --- duration 三格式兼容 ---
test("parseDuration 兼容秒数/H:MM:SS/M:SS", () => {
  assert.equal(parseDuration("2710"), 2710);
  assert.equal(parseDuration("0:33:58"), 2038);
  assert.equal(parseDuration("1:02:25"), 3745);
  assert.equal(parseDuration("19:07"), 1147);
  assert.equal(parseDuration(""), 0);
  assert.equal(parseDuration("abc"), 0);
  assert.equal(parseDuration("1:2:3:4"), 0);
});

test("formatDuration 反向格式化", () => {
  assert.equal(formatDuration(2038), "33:58");
  assert.equal(formatDuration(3745), "1:02:25");
  assert.equal(formatDuration(0), "0:00");
});

// --- HTML 清洗 ---
test("stripHtml 把转义 HTML 清洗为纯文本", () => {
  const escaped = "&lt;img src=&quot;https://image.xyzcdn.net/a.png&quot;&gt;&lt;p&gt;&lt;span&gt;正片开始&lt;/span&gt;&lt;/p&gt;";
  assert.equal(stripHtml(escaped), "正片开始");
});

// 回归（2026-12-17）：show notes 是 <p>/<br> 分段的 HTML，此前被压成单行，
// extractTimeline 按 \n 分行只能解析出第一个时间戳——进度条锚点/单集页时间轴失效。
test("stripHtml 保留行结构：块级段落各成一行（时间轴锚点依赖换行分块）", () => {
  const html = "&lt;p&gt;00:30 开场介绍&lt;/p&gt;&lt;p&gt;15:30 嘉宾登场&lt;br&gt;45:00 问答环节&lt;/p&gt;";
  assert.equal(stripHtml(html), "00:30 开场介绍\n\n15:30 嘉宾登场\n45:00 问答环节", "每个 <p>/<br> 块级边界应成为换行");
});

test("真实 fixture：单集 description 清洗后保留多行结构", () => {
  const feed = parseFeed(fixtureXml, FEED_URL, parseSimpleXml);
  const multiline = feed.episodes.filter((episode) => episode.description.includes("\n"));
  assert.ok(multiline.length > 0, "多段 show notes 应清洗为多行文本（此前被压成单行）");
  for (const episode of feed.episodes) assert.ok(!episode.description.includes("<"), "清洗后仍应为纯文本");
});

// --- 真实 fixture：屠龙之术镜像 feed ---
const fixtureXml = readFileSync(FIXTURE_PATH, "utf8");

test("parseFeed 解析屠龙之术真实 feed：频道与单集字段完整", () => {
  const feed = parseFeed(fixtureXml, FEED_URL, parseSimpleXml);
  assert.equal(feed.title, "屠龙之术");
  assert.equal(feed.author, "庄明浩");
  assert.ok(feed.image.startsWith("https://image.xyzcdn.net/"), "频道封面缺失");
  assert.equal(feed.episodes.length, 15, "应为 15 集（小宇宙公开上限）");

  const first = feed.episodes[0];
  assert.ok(first.id.includes("xiaoyuzhoufm.com/episode/"), "guid 应含单集链接");
  assert.ok(first.title.length > 5, "标题缺失");
  assert.ok(first.pubDate.includes("GMT"), "pubDate 缺失");
  assert.ok(first.duration > 0, "itunes:duration 应解析为秒");
  assert.ok(first.media?.source?.url.includes("media.xyzcdn.net"), "enclosure 音频直链缺失");
  assert.equal(first.media.source.type, "audio/mpeg");
  assert.ok(!first.description.includes("<"), "description 应已清洗为纯文本");
});

test("normalizeEpisode 字段形贴近小宇宙 API（audioOf 可原样消费）", () => {
  const feed = parseFeed(fixtureXml, FEED_URL, parseSimpleXml);
  // 复刻 app.js audioOf() 的取值链，验证第一个分支就能拿到 URL
  const audioOf = (item) => item?.media?.source?.url || item?.media?.url || item?.enclosure?.url || item?.audioUrl || item?.url || "";
  for (const episode of feed.episodes) {
    assert.ok(audioOf(episode).startsWith("https://media.xyzcdn.net/"), `audioOf 取不到音频：${episode.title}`);
  }
});

test("parseFeed 拒绝非 RSS 内容（如 403 HTML 拦截页）", () => {
  assert.throws(() => parseFeed("<!doctype html><html><title>403 · 无法访问</title>", FEED_URL, parseSimpleXml), /不是 RSS feed/);
  assert.throws(() => parseFeed("", FEED_URL, parseSimpleXml), /为空/);
});

// --- 增量合并 ---
test("mergeEpisodes 按 id 去重并保留本地播放状态", () => {
  const incoming = [
    { id: "ep-a", title: "A", pubDate: "Mon, 01 Dec 2026 00:00:00 GMT", media: { source: { url: "https://m/a.m4a" } } },
    { id: "ep-b", title: "B", pubDate: "Tue, 02 Dec 2026 00:00:00 GMT", media: { source: { url: "https://m/b.m4a" } } }
  ];
  const existingState = {
    __lastBuildDate: "old",
    episodes: [
      { id: "ep-a", title: "A旧", played: true, playPosition: 120 },
      { id: "ep-old", title: "已下架", played: false }
    ]
  };
  const { episodes, changed } = mergeEpisodes(existingState, incoming, { lastBuildDate: "new" });
  assert.equal(changed, true);
  const byId = Object.fromEntries(episodes.map((e) => [e.id, e]));
  assert.equal(byId["ep-a"].title, "A", "应取 feed 新标题");
  assert.equal(byId["ep-a"].played, true, "本地已读状态应保留");
  assert.equal(byId["ep-a"].playPosition, 120, "本地进度应保留");
  assert.ok(byId["ep-old"], "feed 中消失的老单集应保留");
  assert.equal(episodes[0].id, "ep-b", "应按 pubDate 倒序");
});

test("mergeEpisodes lastBuildDate 未变时跳过", () => {
  const state = { __lastBuildDate: "same", episodes: [{ id: "ep-a" }] };
  const { episodes, changed } = mergeEpisodes(state, [{ id: "ep-b" }], { lastBuildDate: "same" });
  assert.equal(changed, false);
  assert.equal(episodes.length, 1, "跳过时应原样返回");
});

// --- 生产解析器 simpleParseXml：MV3 service worker 无 DOM，订阅解析走它（回归 DOMParser 缺失） ---
test("simpleParseXml 解析真实 feed（service worker 无 DOM，与注入解析器同结果）", () => {
  const feed = parseFeed(fixtureXml, FEED_URL, simpleParseXml);
  assert.equal(feed.title, "屠龙之术");
  assert.equal(feed.author, "庄明浩");
  assert.ok(feed.image.startsWith("https://image.xyzcdn.net/"), "频道封面缺失");
  assert.equal(feed.episodes.length, 15, "应为 15 集");
  const first = feed.episodes[0];
  assert.ok(first.id.includes("xiaoyuzhoufm.com/episode/"), "guid 应含单集链接");
  assert.ok(first.duration > 0, "itunes:duration 应解析为秒");
  assert.ok(first.media?.source?.url.includes("media.xyzcdn.net"), "enclosure 音频直链缺失");
  assert.ok(!first.description.includes("<"), "description 应已清洗为纯文本");
});

test("simpleParseXml 支持 CDATA 字面量与属性实体解码", () => {
  const xml = '<?xml version="1.0"?><rss version="2.0"><channel>' +
    "<title><![CDATA[测试 & 播客]]></title>" +
    "<item><title>EP1 &amp; 精华</title><guid>g-1</guid><link>https://a.com/l</link>" +
    '<enclosure url="https://a.com/x.mp3?a=1&amp;b=2" type="audio/mpeg" /></item>' +
    "</channel></rss>";
  const feed = parseFeed(xml, "https://a.com/feed.xml", simpleParseXml);
  assert.equal(feed.title, "测试 & 播客", "CDATA 应字面保留 &");
  assert.equal(feed.episodes[0].title, "EP1 & 精华", "文本实体应解码");
  assert.equal(feed.episodes[0].media.source.url, "https://a.com/x.mp3?a=1&b=2", "属性实体应解码");
});
