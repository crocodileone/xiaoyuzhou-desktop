// RSS 订阅源解析层：把标准 podcast RSS（含小宇宙镜像 feed）归一化为内部结构。
// 解析器注入（parseXml 参数）：MV3 service worker 无 DOM，生产用内置纯 JS 解析器 simpleParseXml，Node 测试可注入自实现，核心逻辑零依赖。
// 字段取舍参照 Kasts UpdateFeedJob（GPL）：只取标准 RSS/iTunes 命名空间字段，不搬其代码。

const NAMED_ENTITIES = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ",
  "#39": "'", "#x27": "'"
};

export function decodeEntities(text) {
  return String(text ?? "").replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (match, name) => {
    const key = name.startsWith("#") ? name.toLowerCase() : name;
    if (NAMED_ENTITIES[key] !== undefined) return NAMED_ENTITIES[key];
    if (name.startsWith("#x") || name.startsWith("#X")) {
      const code = parseInt(name.slice(2), 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
    }
    if (name.startsWith("#")) {
      const code = parseInt(name.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
    }
    return match;
  });
}

// itunes:duration 三种格式：纯秒数字符串 / H:MM:SS / M:SS（Kasts 同款兼容需求）
export function parseDuration(value) {
  const text = String(value ?? "").trim();
  if (!text) return 0;
  if (/^\d+$/.test(text)) return parseInt(text, 10);
  const parts = text.split(":").map((part) => part.trim());
  if (!parts.length || parts.length > 3 || parts.some((part) => !/^\d+$/.test(part))) return 0;
  let seconds = 0;
  for (const part of parts) seconds = seconds * 60 + parseInt(part, 10);
  return seconds;
}

export function formatDuration(seconds) {
  const total = Math.max(0, Math.floor(Number(seconds) || 0));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const rest = total % 60;
  const pad = (value) => String(value).padStart(2, "0");
  return hours > 0 ? `${hours}:${pad(minutes)}:${pad(rest)}` : `${minutes}:${pad(rest)}`;
}

// 小宇宙镜像 feed 的 description 是转义 HTML（含 <img>/<p>/<a>），
// 渲染前须清洗为纯文本或白名单 HTML，此处提供纯文本化（防 XSS 的最稳做法）。
// 块级标签（<p>/<br>/<li>/<h*> 等）转换成换行以保留 Show Notes 时间轴的行结构——
// parseContent/extractTimeline 按 \n 分行，压成单行会只剩第一个时间戳。
const STRIP_HTML_BLOCK_TAG = /<\/?(?:p|div|li|ul|ol|h[1-6]|tr|blockquote|section|article|aside|figure|figcaption|pre|hr)[^>]*>/gi;

export function stripHtml(html) {
  const text = decodeEntities(String(html ?? ""))
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(STRIP_HTML_BLOCK_TAG, "\n")
    .replace(/<[^>]*>/g, " ")
    .split("\n")
    .map((line) => line.replace(/\s+/g, " ").trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return text;
}

function firstText(node, tagName) {
  const direct = node.getElementsByTagName(tagName);
  if (direct.length) return (direct[0].textContent || "").trim();
  // 命名空间前缀形式（itunes:duration 等）：getElementsByTagName 在部分解析器下带冒号查不到，兜底遍历
  for (const child of node.children || []) {
    if (child.tagName && child.tagName.split(":").pop() === tagName.split(":").pop() &&
        (child.tagName.startsWith(`${tagName.split(":")[0]}:`) || tagName.includes(":"))) {
      return (child.textContent || "").trim();
    }
  }
  return "";
}

function firstAttr(node, tagName, attr) {
  const direct = node.getElementsByTagName(tagName);
  if (direct.length && direct[0].getAttribute(attr)) return direct[0].getAttribute(attr).trim();
  for (const child of node.children || []) {
    const local = child.tagName ? child.tagName.split(":").pop() : "";
    if (local === tagName.split(":").pop() && child.getAttribute && child.getAttribute(attr)) {
      return child.getAttribute(attr).trim();
    }
  }
  // 无属性形态：URL 在子标签里（如 <image><url>…</url></image>、<itunes:image> 空标签无此形态）
  if (direct.length) {
    const innerTag = attr === "href" ? "href" : "url";
    const inner = direct[0].getElementsByTagName(innerTag);
    for (const child of inner) {
      const text = (child.textContent || "").trim();
      if (text) return text;
    }
  }
  return "";
}

export function normalizeEpisode(item, feedUrl) {
  const guid = firstText(item, "guid") || firstText(item, "link");
  const enclosureUrl = firstAttr(item, "enclosure", "url");
  const enclosureType = firstAttr(item, "enclosure", "type") || "audio/mpeg";
  return {
    id: guid,
    feedUrl,
    title: decodeEntities(firstText(item, "title")) || "(无标题)",
    link: firstText(item, "link"),
    pubDate: firstText(item, "pubDate"),
    description: stripHtml(firstText(item, "description")),
    duration: parseDuration(firstText(item, "itunes:duration")),
    image: firstAttr(item, "itunes:image", "href"),
    // 刻意贴近小宇宙 API 返回形：app.js 的 audioOf() 原样可吃（media.source.url 分支）
    media: enclosureUrl ? { source: { url: enclosureUrl, type: enclosureType } } : null,
    played: false,
    playPosition: 0
  };
}

export function normalizeFeed(doc, feedUrl) {
  const channel = doc.getElementsByTagName("channel")[0];
  if (!channel) throw new Error("不是有效的 RSS feed（缺少 channel）");
  const items = [...channel.getElementsByTagName("item")]
    .map((item) => normalizeEpisode(item, feedUrl))
    .filter((episode) => episode.id);
  return {
    url: feedUrl,
    title: decodeEntities(firstText(channel, "title")) || feedUrl,
    author: decodeEntities(firstText(channel, "itunes:author")),
    image: firstAttr(channel, "image", "url") || firstAttr(channel, "itunes:image", "href"),
    description: stripHtml(firstText(channel, "description")),
    link: firstText(channel, "link"),
    language: firstText(channel, "language"),
    lastBuildDate: firstText(channel, "lastBuildDate"),
    addedAt: new Date().toISOString(),
    episodes: items
  };
}

// 入口：xmlText 为 feed 原文；parseXml(xmlText) 须返回带 getElementsByTagName/children/textContent/getAttribute 的文档对象
export function parseFeed(xmlText, feedUrl, parseXml) {
  const text = String(xmlText ?? "").trim();
  if (!text) throw new Error("feed 内容为空");
  if (!/<rss[\s>]|<feed[\s>]/i.test(text)) {
    const snippet = text.slice(0, 120).replace(/\s+/g, " ");
    throw new Error(`返回的不是 RSS feed：${snippet}`);
  }
  const doc = parseXml(text);
  const feed = normalizeFeed(doc, feedUrl);
  if (!feed.episodes.length) throw new Error("feed 中没有可识别的单集");
  return feed;
}

// MV3 background 是 service worker，无 DOM（window/document 等 DOM API 均不可用），
// 订阅解析不能依赖浏览器 DOM。simpleParseXml 是纯 JS 实现，产出与浏览器 DOM 解析器
// 同形的节点（tagName/children/textContent/getAttribute/getElementsByTagName），
// 供 normalizeFeed/firstText/firstAttr 消费；Node 测试亦可直接使用（无需注入）。
// 支持：XML 声明/PI、注释、DOCTYPE、CDATA（字面量不解码）、命名空间前缀标签、
// 单/双引号属性（属性值解码实体）、文本（解码实体）、自闭合与未闭合标签容错。
function makeXmlElement(tagName, attributes) {
  return {
    tagName,
    attributes: attributes || {},
    children: [],
    _text: "",
    getAttribute(name) { return this.attributes[name] ?? null; },
    get textContent() {
      return this._text + this.children.map((child) => child.textContent).join("");
    },
    getElementsByTagName(name) {
      const local = String(name).split(":").pop();
      const results = [];
      const walk = (node) => {
        for (const child of node.children) {
          if (child.tagName.split(":").pop() === local) results.push(child);
          walk(child);
        }
      };
      walk(this);
      return results;
    }
  };
}

export function simpleParseXml(xmlText) {
  const src = String(xmlText ?? "");
  const n = src.length;
  const root = makeXmlElement("#document", {});
  const stack = [root];
  let textBuf = "";
  const flushText = () => {
    if (textBuf) { stack[stack.length - 1]._text += textBuf; textBuf = ""; }
  };
  let i = 0;
  while (i < n) {
    const lt = src.indexOf("<", i);
    if (lt === -1) { textBuf += decodeEntities(src.slice(i)); break; }
    if (lt > i) textBuf += decodeEntities(src.slice(i, lt));
    if (src.startsWith("<!--", lt)) {
      const end = src.indexOf("-->", lt + 4);
      i = end === -1 ? n : end + 3;
      continue;
    }
    if (src.startsWith("<![CDATA[", lt)) {
      const end = src.indexOf("]]>", lt + 9);
      textBuf += end === -1 ? src.slice(lt + 9) : src.slice(lt + 9, end); // CDATA 字面量，不解码实体
      i = end === -1 ? n : end + 3;
      continue;
    }
    if (src.startsWith("<?", lt)) {
      const end = src.indexOf("?>", lt + 2);
      i = end === -1 ? n : end + 2;
      continue;
    }
    if (src.startsWith("<!", lt)) {
      const end = src.indexOf(">", lt + 2);
      i = end === -1 ? n : end + 1;
      continue;
    }
    if (src.startsWith("</", lt)) {
      const end = src.indexOf(">", lt + 2);
      const raw = (end === -1 ? src.slice(lt + 2) : src.slice(lt + 2, end)).trim();
      const name = raw.split(/\s/)[0];
      flushText();
      for (let s = stack.length - 1; s > 0; s--) {
        if (stack[s].tagName === name) { stack.length = s; break; }
      }
      i = end === -1 ? n : end + 1;
      continue;
    }
    // 开标签 / 自闭合标签
    let j = lt + 1;
    let nameEnd = j;
    while (nameEnd < n && !/\s/.test(src[nameEnd]) && src[nameEnd] !== ">" && src[nameEnd] !== "/") nameEnd++;
    const tagName = src.slice(j, nameEnd);
    if (!tagName || !/^[a-zA-Z_]/.test(tagName)) {
      // 孤立 < 或非法标签名：当文本处理，前进一个字符
      textBuf += "<";
      i = lt + 1;
      continue;
    }
    flushText();
    const attrs = {};
    let attrEnd = nameEnd;
    let selfClose = false;
    while (attrEnd < n) {
      const c = src[attrEnd];
      if (c === ">") { attrEnd++; break; }
      if (c === "/" && src[attrEnd + 1] === ">") { selfClose = true; attrEnd += 2; break; }
      if (/\s/.test(c)) { attrEnd++; continue; }
      let aStart = attrEnd;
      while (attrEnd < n && !/[\s=>]/.test(src[attrEnd])) attrEnd++;
      const attrName = src.slice(aStart, attrEnd);
      while (attrEnd < n && /\s/.test(src[attrEnd])) attrEnd++;
      if (src[attrEnd] === "=") {
        attrEnd++;
        while (attrEnd < n && /\s/.test(src[attrEnd])) attrEnd++;
        const q = src[attrEnd];
        if (q === '"' || q === "'") {
          attrEnd++;
          const vStart = attrEnd;
          while (attrEnd < n && src[attrEnd] !== q) attrEnd++;
          attrs[attrName] = decodeEntities(src.slice(vStart, attrEnd));
          attrEnd++;
        } else {
          const vStart = attrEnd;
          while (attrEnd < n && !/[\s>]/.test(src[attrEnd])) attrEnd++;
          attrs[attrName] = decodeEntities(src.slice(vStart, attrEnd));
        }
      } else if (attrName) {
        attrs[attrName] = "";
      }
    }
    const node = makeXmlElement(tagName, attrs);
    stack[stack.length - 1].children.push(node);
    if (!selfClose) stack.push(node);
    i = attrEnd;
  }
  flushText();
  return root;
}

// 增量合并：按 id(guid) 去重，新单集插前，保留本地 played/playPosition；
// lastBuildDate 未变且 force 不为 true 时跳过（省流量，Kasts lastHash 同理）
export function mergeEpisodes(existing, incoming, { force = false, lastBuildDate = "" } = {}) {
  if (!force && lastBuildDate && existing.__lastBuildDate === lastBuildDate) {
    return { episodes: existing.episodes, changed: false };
  }
  const byId = new Map(existing.episodes.map((episode) => [episode.id, episode]));
  const merged = [];
  const seen = new Set();
  for (const episode of incoming) {
    seen.add(episode.id);
    const old = byId.get(episode.id);
    if (old) {
      merged.push({ ...episode, played: old.played, playPosition: old.playPosition, firstSeenAt: old.firstSeenAt });
    } else {
      merged.push({ ...episode, firstSeenAt: new Date().toISOString() });
    }
  }
  for (const [id, old] of byId) {
    if (!seen.has(id)) merged.push(old); // feed 里消失的老单集保留本地记录
  }
  merged.sort((a, b) => new Date(b.pubDate || 0) - new Date(a.pubDate || 0));
  return { episodes: merged, changed: true, __lastBuildDate: lastBuildDate };
}
