// 订阅源搜索备选：把播客名/链接解析为可订阅的 RSS 地址。
// 策略（按可靠性排序，全部公开接口，不碰任何平台账号）：
//   1. 已是 RSS/Atom → 直接采用
//   2. 小宇宙节目链接 → RSSHub 镜像路径（官方 feed.xyzfm.space 有 IP 白名单，直连必 403）
//   3. 喜马拉雅专辑链接 → 专辑页 .xml（2026-12 官方开放 RSS 分发）
//   4. iTunes Search/lookup API → feedUrl（Apple 目录反查；小宇宙托管节目会返回白名单地址，需再转镜像）
//   5. 纯文字搜索 → iTunes Search；结果附 RSSHub/xyz2rss/Neodb/getpodcast 人工查找入口
// 外部服务（RSSHub 实例、xyz2rss 收录表）可用性不受本项目控制，统一做容错与来源标注。

const XIAOYUZHOU_PODCAST_RE = /xiaoyuzhoufm\.com\/podcast\/([0-9a-f]{24})/i;
const XIMALAYA_ALBUM_RE = /ximalaya\.com\/album\/(\d+)/i;
// 小宇宙域名但非节目页（单集页/专题页/分享短链等）：提取不出节目 pid，
// 须明确报错引导粘节目主页，否则会掉进 iTunes 文字搜索报「找不到可订阅节目」误导用户
const XIAOYUZHOU_DOMAIN_RE = /xiaoyuzhoufm\.com\//i;
// 路径末段为 .xml/.rss（点号或斜杠开头皆可，兼容 feeds.x.com/path/rss 与 /feed.xml）
const RSS_HINT_RE = /^https?:\/\/.+[./](xml|rss)([?#].*)?$/i;

export const DEFAULT_RSSHUB_BASE = "https://rsshub.bestblogs.dev";

// 搜索入口目录：程序化拿不到 feed 时，给用户的人工查找途径（打开即用，不做请求）
export const SEARCH_PORTALS = [
  { id: "neodb", label: "Neodb（中文热门播客收录，条目页直接给 RSS）", url: "https://neodb.social/search?q=" },
  { id: "getpodcast", label: "getpodcast.xyz（喜马拉雅/荔枝/网易云转 RSS 汇总）", url: "https://getpodcast.xyz/" },
  { id: "xyz2rss", label: "xyz2rss（小宇宙转 RSS，GitHub Pages 静态收录表）", url: "https://q1ngyunn.github.io/xyz2rss/" },
  { id: "rsshub-radar", label: "RSSHub Radar（浏览器插件，自动探测页面 RSS）", url: "https://github.com/DIYgod/RSSHub-Radar" }
];

export function isRssUrl(value) {
  return RSS_HINT_RE.test(String(value ?? "").trim());
}

// 中文搜索词校验：至少 2 个中文字符（URL/Apple ID 等其他输入不受此限）
export function hasMinChineseLength(value) {
  const text = String(value ?? "").trim();
  return (text.match(/[\u4e00-\u9fff]/g) || []).length >= 2;
}

// 已知镜像/订阅服务的 feed 路径形态（无 .xml 扩展名但确实是 RSS）：
// RSSHub 小宇宙路由 /xiaoyuzhou/podcast/<pid>
const KNOWN_FEED_PATH_RE = /\/xiaoyuzhou\/podcast\/[0-9a-f]{24}\/?$/i;

export function isKnownFeedUrl(value) {
  const text = String(value ?? "").trim();
  return isRssUrl(text) || KNOWN_FEED_PATH_RE.test(text);
}

export function xiaoyuzhouPodcastId(value) {
  const match = String(value ?? "").match(XIAOYUZHOU_PODCAST_RE);
  return match ? match[1] : null;
}

export function ximalayaAlbumId(value) {
  const match = String(value ?? "").match(XIMALAYA_ALBUM_RE);
  return match ? match[1] : null;
}

// 小宇宙官方 feed 地址 → RSSHub 镜像路径（834hyx3v9k74 这类 feed 码与 pid 不同源，
// 镜像只认 pid，所以拿官方 feedUrl 反推 pid 不可行——改为：镜像路径由调用方给 pid，
// 这里只负责识别"这是小宇宙官方 feed，不能直接用"）
export function isXiaoyuzhouOfficialFeed(feedUrl) {
  return /feed\.xyzfm\.space\//i.test(String(feedUrl ?? ""));
}

// 从单集/节目链接里提取小宇宙 pid（iTunes 结果里只有 feedUrl 时用节目主页反查）
export function xiaoyuzhouPidFromUrl(value) {
  const match = String(value ?? "").match(/xiaoyuzhoufm\.com\/(?:podcast|episode)\/([0-9a-f]{24})/i);
  return match ? match[1] : null;
}

// 从 Apple 播客页 HTML 提取小宇宙 pid：页面内链含 xiaoyuzhoufm.com/podcast/<pid>，
// 或 __NEXT_DATA__ 里的 "pid":"<24hex>"。两条都取，取第一个命中的。
// 实测（2026-12-09）：podcasts.apple.com/cn/podcast/id1709213889 页内同时含两种形态。
export function xiaoyuzhouPidFromHtml(html) {
  const text = String(html ?? "");
  return xiaoyuzhouPidFromUrl(text) || (text.match(/"pid":"([0-9a-f]{24})"/i)?.[1] ?? null);
}

export function rsshubPodcastUrl(pid, rsshubBase = DEFAULT_RSSHUB_BASE) {
  if (!/^[0-9a-f]{24}$/i.test(String(pid ?? ""))) throw new Error("小宇宙节目 ID 无效（应为 24 位十六进制）");
  return `${String(rsshubBase).replace(/\/$/, "")}/xiaoyuzhou/podcast/${pid}`;
}

export function ximalayaAlbumXmlUrl(albumId) {
  if (!/^\d+$/.test(String(albumId ?? ""))) throw new Error("喜马拉雅专辑 ID 无效");
  return `https://www.ximalaya.com/album/${albumId}.xml`;
}

// iTunes Search/lookup 结果归一化。fetchJson 注入（background 用 fetch，测试注入假数据）
export async function itunesSearch(term, fetchJson, { country = "cn", limit = 10, rsshubBase = DEFAULT_RSSHUB_BASE } = {}) {
  const keyword = String(term ?? "").trim();
  if (!keyword) throw new Error("搜索词不能为空");
  const data = await fetchJson(
    `https://itunes.apple.com/search?term=${encodeURIComponent(keyword)}&media=podcast&country=${encodeURIComponent(country)}&limit=${limit}`
  );
  return normalizeItunesResults(data, { rsshubBase });
}

// 按 Apple ID 反查（用户手里只有 podcasts.apple.com 链接时用）
export async function itunesLookup(appleId, fetchJson, { country = "cn", rsshubBase = DEFAULT_RSSHUB_BASE } = {}) {
  const id = String(appleId ?? "").trim();
  if (!/^\d+$/.test(id)) throw new Error("Apple Podcasts ID 应为纯数字");
  const data = await fetchJson(`https://itunes.apple.com/lookup?id=${id}&country=${encodeURIComponent(country)}`);
  return normalizeItunesResults(data, { rsshubBase });
}

export function normalizeItunesResults(data, { rsshubBase = DEFAULT_RSSHUB_BASE } = {}) {
  const results = Array.isArray(data?.results) ? data.results : [];
  return results
    .filter((item) => item?.kind === "podcast" || item?.collectionName)
    .map((item) => {
      const feedUrl = String(item.feedUrl || "");
      const blocked = isXiaoyuzhouOfficialFeed(feedUrl);
      // 小宇宙托管节目：iTunes 给的官方 feed 必被白名单拦，标注出来并提示走镜像
      const note = blocked
        ? "小宇宙官方 feed 受 IP 白名单限制，请改用 RSSHub 镜像订阅（提供节目主页链接可自动转换）"
        : "";
      return {
        source: "itunes",
        name: item.collectionName || item.trackName || "",
        artist: item.artistName || "",
        appleUrl: item.collectionViewUrl || "",
        feedUrl: blocked ? "" : feedUrl,
        blockedFeed: blocked,
        note
      };
    })
    .filter((item) => item.feedUrl || item.blockedFeed);
}

// 输入总入口：用户粘贴任何东西（RSS/节目页/专辑页/纯文字）都先过这里
export function resolveInput(value, { rsshubBase = DEFAULT_RSSHUB_BASE } = {}) {
  const input = String(value ?? "").trim();
  if (!input) throw new Error("输入不能为空");
  if (isKnownFeedUrl(input)) {
    return { kind: "rss", feedUrl: input, note: "已是 RSS 地址，可直接订阅" };
  }
  const xyzPid = xiaoyuzhouPodcastId(input);
  if (xyzPid) {
    return { kind: "rsshub", feedUrl: rsshubPodcastUrl(xyzPid, rsshubBase), note: "小宇宙节目页 → RSSHub 镜像 feed" };
  }
  const xmlyAlbum = ximalayaAlbumId(input);
  if (xmlyAlbum) {
    return { kind: "ximalaya", feedUrl: ximalayaAlbumXmlUrl(xmlyAlbum), note: "喜马拉雅专辑页 → 官方 .xml RSS" };
  }
  if (XIAOYUZHOU_DOMAIN_RE.test(input)) {
    throw new Error("这不是小宇宙节目页链接：单集页/专题/分享短链无法直接订阅，请打开该节目的主页，粘形如 xiaoyuzhoufm.com/podcast/<24位ID> 的地址");
  }
  return { kind: "text", note: "非 RSS/平台链接，将按文字搜索 iTunes 目录" };
}
