import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

// 小宇宙 API 系与登录系已随 RSS 订阅源化整体移除（见 background.js 注释与实施计划 C-1/C-2）。
// 旧测试（端点映射/跨设备进度/标记听过/二维码防竞态）测的是已删功能，已删除；
// 此文件只保留仍活着的结构接线断言：
//   - 侧栏路由与 routeMeta/渲染分支一致（阶段二-C UI 改造时继续用）
//   - RSS 消息组接线完整（feed-add/remove/list/refresh、episodes-list、search、discover）
//   - 遗留登录存储清理接线（onInstalled 清除 xyzAuth/xyzDeviceId）

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const backgroundSource = readFileSync(path.join(projectRoot, "background.js"), "utf8");
const appSource = readFileSync(path.join(projectRoot, "app.js"), "utf8");
const appHtml = readFileSync(path.join(projectRoot, "app.html"), "utf8");
const feedParserSource = readFileSync(path.join(projectRoot, "feed_parser.js"), "utf8");

test("侧栏路由与 routeMeta / 渲染分支一致", () => {
  const htmlRoutes = [...appHtml.matchAll(/data-route="([a-z]+)"/g)].map((match) => match[1]);
  assert.deepEqual(new Set(htmlRoutes).size, htmlRoutes.length, "侧栏出现重复路由");
  const routeMetaBlock = appSource.match(/const routeMeta = \{([\s\S]*?)\};/)?.[1] || "";
  const metaRoutes = [...routeMetaBlock.matchAll(/^\s{2}([a-z]+):/gm)].map((match) => match[1]);
  for (const route of htmlRoutes) {
    assert.ok(metaRoutes.includes(route), `routeMeta 缺少 ${route}`);
  }
});

test("RSS 消息组在 background.js 接线完整", () => {
  for (const messageType of [
    "feed-add",
    "feed-remove",
    "feed-list",
    "feed-refresh",
    "episodes-list",
    "feed-search",
    "feed-discover",
    "reset-settings"
  ]) {
    assert.match(
      backgroundSource,
      new RegExp(`case "${messageType.replace(/-/g, "\\-")}"`),
      `消息路由缺少 ${messageType}`
    );
  }
});

test("RSS 处理函数定义齐全", () => {
  for (const fn of [
    "async function feedAdd(",
    "async function feedRemove(",
    "async function feedList(",
    "async function feedRefresh(",
    "async function episodesList(",
    "async function feedSearch(",
    "async function feedDiscover("
  ]) {
    assert.ok(
      backgroundSource.includes(fn),
      `background.js 缺少 ${fn}`
    );
  }
});

test("遗留登录存储清理接线完整（onInstalled 清除 xyzAuth/xyzDeviceId）", () => {
  assert.match(backgroundSource, /const LEGACY_STORAGE_KEYS = \["xyzAuth", "xyzDeviceId"\]/);
  assert.match(backgroundSource, /chrome\.runtime\.onInstalled\.addListener/);
  assert.match(backgroundSource, /chrome\.storage\.local\.remove\(LEGACY_STORAGE_KEYS\)/);
});

test("小宇宙 API 系与登录系确已移除（防回归）", () => {
  for (const symbol of [
    "const UPSTREAM",
    "const API_ENDPOINTS",
    "const APP_HEADERS",
    "async function requestJson(",
    "async function loginWithSms(",
    "async function sendSmsCode(",
    "async function createQrLogin(",
    "async function pollQrLogin(",
    "async function fetchApi(",
    "async function exportOfficialTranscript(",
    "case \"get-auth\"",
    "case \"qr-create\"",
    "case \"api\":"
  ]) {
    assert.ok(
      !backgroundSource.includes(symbol),
      `已删符号回流：${symbol}（小宇宙 API/登录系不应再出现）`
    );
  }
});

test("下载/转写默认目录不再绑定小宇宙命名", () => {
  assert.ok(!backgroundSource.includes("小宇宙音频"), "默认音频目录仍绑定小宇宙命名");
  assert.ok(!backgroundSource.includes("小宇宙转写稿"), "默认转写稿目录仍绑定小宇宙命名");
  assert.match(backgroundSource, /PodDesk音频/);
  assert.match(backgroundSource, /PodDesk转写稿/);
});

test("恢复默认接线完整（resetSettings 清除存储 + 对话框 + 按钮）", () => {
  assert.match(backgroundSource, /async function resetSettings\(\)/);
  assert.match(backgroundSource, /chrome\.storage\.local\.remove\(SETTINGS_KEY\)/);
  assert.match(appSource, /resetSettingsToDefaults/);
  assert.match(appSource, /reset-settings-dialog/);
  assert.match(appHtml, /id="reset-settings-dialog"/);
  assert.match(appHtml, /id="reset-settings-confirm"/);
});

test("网络请求容错接线完整（fetchWithRetry 超时重试 + 搜索缓存）", () => {
  // fetchWithRetry：AbortController 超时 + 失败重试
  assert.match(backgroundSource, /async function fetchWithRetry\(/);
  assert.match(backgroundSource, /new AbortController\(\)/);
  assert.match(backgroundSource, /controller\.abort\(\)/);
  // fetchFeedXml / fetchJsonUrl 走容错包装
  assert.match(backgroundSource, /fetchWithRetry\(feedUrl/);
  assert.match(backgroundSource, /fetchWithRetry\(url/);
  // 搜索结果短期缓存：feedSearch 走 cachedSearch，订阅变更失效
  assert.match(backgroundSource, /function cachedSearch\(/);
  assert.match(backgroundSource, /cachedSearch\(`search:/);
  assert.match(backgroundSource, /cachedSearch\(`lookup:/);
  assert.match(backgroundSource, /invalidateSearchCache\(\); \/\/ 订阅状态变了/);
});

test("service worker 代码不得引用 DOM API（MV3 无 DOMParser，订阅解析走纯 JS）", () => {
  // background.js 与 feed_parser.js 跑在 MV3 service worker，DOMParser/document 不可用；
  // 曾因 domParseXml 用 new DOMParser() 报「DOMParser is not defined」，订阅/刷新全挂。
  // app.js 是扩展页（有 DOM，episodeContentOf 用 DOMParser 合法），不在此列。
  assert.doesNotMatch(backgroundSource, /DOMParser|domParseXml|parseFromString/, "background.js 不得引用 DOM API");
  assert.doesNotMatch(feedParserSource, /DOMParser|domParseXml|parseFromString/, "feed_parser.js 不得引用 DOM API");
  assert.match(backgroundSource, /simpleParseXml/, "background.js 应使用纯 JS 解析器 simpleParseXml");
});

test("发现页热点 15 个接线完整（用户定夺值）", () => {
  // 关键接线：discoverFromKeywords 必须收到 limit——不传则默认截断候选池，
  // 榜单接口常态失败时首页凑不满 15（静默降级，无报错难察觉）。
  // exclude（拉黑名单 ∪ 已订阅 feedUrl）同步透传：不传则拉黑/已订阅剔除失效，节目复活上屏。
  assert.match(backgroundSource, /discoverFromKeywords\(fetchJsonUrl, \{ rng, limit: count, exclude \}\)/);
  assert.match(backgroundSource, /feedDiscover\(\{ limit = 15, exclude \}/);
  assert.match(backgroundSource, /pickHotPicks\(keywordResults, chartResults, \{ limit: count, exclude, rng \}\)/);
  assert.match(backgroundSource, /feedDiscover\(\{ limit: message\.limit, exclude: message\.exclude \}\)/);
  assert.match(appSource, /send\("feed-discover", \{ limit: 15, exclude: \[\.\.\.state\.blockedDiscover, \.\.\.state\.subscribedFeedUrls\] \}/);
});

test("备份设置接线完整（保存/恢复/订阅导出导入/总结记录写回）", () => {
  // 备份走 native host 落盘 JSON；恢复覆盖当前数据。接线断了则保存/恢复静默失败。
  assert.match(backgroundSource, /case "backup-pick-file"/);
  assert.match(backgroundSource, /case "backup-default-directory"/);
  assert.match(backgroundSource, /case "backup-read"/);
  assert.match(backgroundSource, /case "backup-write"/);
  assert.match(backgroundSource, /case "feeds-export"/);
  assert.match(backgroundSource, /case "feeds-import"/);
  assert.match(backgroundSource, /case "set-summary-history"/);
  assert.match(backgroundSource, /async function setSummaryHistory\(/);
  assert.match(appSource, /send\("backup-write", \{ directory/);
  assert.match(appSource, /send\("backup-pick-file"\)/);
  assert.match(appSource, /send\("feeds-import", \{ feeds/);
  assert.match(appSource, /send\("set-summary-history", \{ history/);
  assert.match(appSource, /\$\("#backup-save-button"\)\.addEventListener\("click", saveBackup\)/);
  assert.match(appSource, /\$\("#backup-restore-button"\)\.addEventListener\("click", restoreBackup\)/);
});

test("备份不含 API Key 明文（Key 仍由 native host 系统凭据存储管理）", () => {
  // collectBackupData 收集的是 get-settings（不含 Key）；备份文件里不得出现 apiKey 字段。
  assert.doesNotMatch(appSource, /collectBackupData[\s\S]{0,400}apiKey/i, "备份收集不得包含 apiKey");
  assert.match(appSource, /send\("get-settings"\)/);
});
