// 发现页热点：从可用源随机挑选节目呈现（用户定夺：替代小宇宙 discovery，随机 15 个）。
// 源策略（按实测可用性排序）：
//   1. iTunes Search API 关键词池 → feedUrl（实测稳定；小宇宙官方 feed 标注 blocked）
//   2. iTunes 热门榜单 charts API → 实测 cn/jp 店 500、us 店连接失败（Apple 侧问题，
//      且文档证实该接口偶发 5xx 是常态）→ 仅作可选增强，失败静默降级，不阻断
// 随机性由调用方注入的 rng 控制（测试注入固定种子，生产用 crypto.getRandomValues）。
// 全部公开接口，不碰任何平台账号。

const DISCOVER_KEYWORDS = [
  "播客", "商业", "科技", "文化", "历史", "财经", "访谈", "随笔",
  "独播客", "对谈", "读书会", "观察", "评论", "生活"
];

const CHART_STOREFRONT = "cn";
export const CHART_URL_TEMPLATE = "https://rss.marketingtools.apple.com/api/v2/{store}/podcasts/top/{limit}/podcasts.json";

export function discoverKeywords() {
  return [...DISCOVER_KEYWORDS];
}

// 确定性 shuffle（Fisher-Yates，rng 注入：() => [0,1) 浮点数）
export function shuffle(items, rng = Math.random) {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

// iTunes 多地区店：同一关键词在不同 storefront 收录/排序不同，轮转可扩大候选池。
// 默认含 cn（主）+ 多个华语/英文店；调用方可覆盖。
const DISCOVER_STOREFRONTS = ["cn", "tw", "hk", "us", "sg"];

// 拉黑过滤：exclude 为黑名单数组（Apple collectionId 或 feedUrl），条目任一命中即剔除。
// 在关键词池截取前过滤，保证拉黑后仍能凑满 limit 个推荐。
function blockSetOf(exclude) {
  return new Set((Array.isArray(exclude) ? exclude : []).map((value) => String(value ?? "")).filter(Boolean));
}

function isBlockedPick(item, blockedSet) {
  if (!blockedSet.size || !item) return false;
  const id = String(item.id ?? "");
  const feedUrl = String(item.feedUrl ?? "");
  return Boolean((id && blockedSet.has(id)) || (feedUrl && blockedSet.has(feedUrl)));
}

// 关键词池轮转抓取：每个关键词 × 每个地区店取 iTunes 搜索结果前若干条，凑足候选池。
// fetchJson 注入（background 用 fetch，测试注入 fixture）。单请求失败静默跳过。
export async function discoverFromKeywords(fetchJson, {
  keywords = DISCOVER_KEYWORDS,
  perKeyword = 5,
  countries = DISCOVER_STOREFRONTS,
  limit = 15,
  exclude = [],
  rng = Math.random
} = {}) {
  if (!Array.isArray(keywords) || !keywords.length) throw new Error("关键词池为空");
  const storeList = Array.isArray(countries) && countries.length ? countries : ["cn"];
  const pool = [];
  const seenIds = new Set();
  for (const keyword of keywords) {
    for (const country of storeList) {
      try {
        const data = await fetchJson(
          `https://itunes.apple.com/search?term=${encodeURIComponent(keyword)}&media=podcast&country=${encodeURIComponent(country)}&limit=${perKeyword}`
        );
        for (const item of Array.isArray(data?.results) ? data.results : []) {
          const id = String(item?.collectionId ?? item?.trackId ?? "");
          const name = String(item?.collectionName ?? item?.trackName ?? "").trim();
          if (!id || !name || seenIds.has(id)) continue;
          seenIds.add(id);
          const feedUrl = String(item?.feedUrl || "");
          const blocked = /feed\.xyzfm\.space\//i.test(feedUrl);
          pool.push({
            source: "itunes-keyword",
            keyword,
            country,
            id,
            name,
            artist: String(item?.artistName || ""),
            appleUrl: String(item?.collectionViewUrl || ""),
            feedUrl: blocked ? "" : feedUrl,
            blockedFeed: blocked,
            note: blocked ? "小宇宙官方 feed 受白名单限制，订阅请提供节目主页链接转 RSSHub 镜像" : ""
          });
        }
      } catch {
        // 单关键词/单地区失败不阻断整池
      }
    }
  }
  const blocked = blockSetOf(exclude);
  const kept = pool.filter((item) => !isBlockedPick(item, blocked));
  const shuffled = shuffle(kept, rng);
  return shuffled.slice(0, Math.max(1, Math.min(limit, shuffled.length || 1)));
}

// 可选增强：Apple 热门榜单。实测该接口对 cn/jp 返回 500、偶发连接失败，
// 因此整体 try/catch 静默降级——返回空数组是预期行为，不是 bug。
export async function discoverFromCharts(fetchJson, {
  storefront = CHART_STOREFRONT,
  limit = 50,
  rng = Math.random
} = {}) {
  try {
    const url = CHART_URL_TEMPLATE
      .replace("{store}", encodeURIComponent(storefront))
      .replace("{limit}", Math.min(100, Math.max(1, limit)));
    const data = await fetchJson(url);
    const rows = Array.isArray(data?.feed?.results) ? data.feed.results : [];
    const pool = rows
      .filter((row) => String(row?.id ?? "").trim() && String(row?.name ?? "").trim())
      .map((row) => ({
        source: "itunes-chart",
        id: String(row.id),
        name: String(row.name).trim(),
        artist: String(row.artistName || ""),
        appleUrl: String(row.url || ""),
        feedUrl: "", // 榜单行不带 feedUrl，订阅时按 id 走 lookup 反查
        appleIdOnly: true,
        note: "榜单条目无直接 feed，订阅时将自动按 Apple ID 反查"
      }));
    return shuffle(pool, rng).slice(0, 20);
  } catch {
    return []; // 静默降级：榜单接口不可用是常态（实测 500/连接失败）
  }
}

// 合并去重 + 随机截取 limit 个（默认 15，用户定夺值）。
// 关键词池优先（带 feedUrl 可直接订阅），榜单补充。exclude 黑名单（id/feedUrl）在此再滤一道，
// 兜住榜单条目（关键词池侧已按 exclude 过滤）。
export function pickHotPicks(keywordResults, chartResults, { limit = 15, exclude = [], rng = Math.random } = {}) {
  const blocked = blockSetOf(exclude);
  const seenIds = new Set();
  const merged = [];
  for (const list of [keywordResults, chartResults]) {
    for (const item of Array.isArray(list) ? list : []) {
      if (!item?.id || seenIds.has(item.id) || isBlockedPick(item, blocked)) continue;
      seenIds.add(item.id);
      merged.push(item);
    }
  }
  return shuffle(merged, rng).slice(0, Math.max(1, limit));
}
