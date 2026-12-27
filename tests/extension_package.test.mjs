import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function chromeReservedEntries(directory, results = []) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.name === ".git") continue;
    // _metadata 是 Chrome 加载带 DNR 静态规则的 unpacked 扩展时自动生成的
    // 索引化规则集缓存（_metadata/generated_indexed_rulesets），不属于源码，跳过
    if (entry.name === "_metadata") continue;
    // __pycache__ 是 Python 字节码缓存（py_compile / import 生成，.gitignore 已忽略），
    // 非 Chrome 保留名也非扩展内容，跳过——否则「开发检查」先 py_compile 再跑测试会误报
    if (entry.name === "__pycache__") continue;
    const entryPath = path.join(directory, entry.name);
    if (entry.name.startsWith("_")) {
      results.push(path.relative(projectRoot, entryPath));
    }
    if (entry.isDirectory()) chromeReservedEntries(entryPath, results);
  }
  return results;
}

test("unpacked extension contains no Chrome-reserved names", () => {
  assert.deepEqual(chromeReservedEntries(projectRoot), []);
});

test("host_permissions 与 CSP 覆盖任意 feed/音频域名（产品要抓任意 RSS）", () => {
  const manifest = JSON.parse(readFileSync(new URL("../manifest.json", import.meta.url), "utf8"));
  const hostPermissions = manifest.host_permissions || [];
  // <all_urls> 或 *://*/* 都算覆盖任意 http(s) 源
  const coversAnyOrigin = hostPermissions.some((p) =>
    p === "<all_urls>" || p === "*://*/*" || (String(p).startsWith("*://") && String(p).endsWith("/*"))
  );
  assert.ok(coversAnyOrigin, `host_permissions 必须覆盖任意域名，当前：${JSON.stringify(hostPermissions)}`);
  // CSP 的 media-src/img-src 必须含裸 scheme 源（https: 或 *），否则任意域音频/封面被拦
  const csp = manifest.content_security_policy?.extension_pages || "";
  const sourcesOf = (name) =>
    (csp.split(";").find((d) => d.trim().startsWith(name)) || "").trim().split(" ").filter(Boolean);
  assert.ok(
    sourcesOf("media-src").some((t) => t === "https:" || t === "*"),
    "CSP media-src 须放行任意 https 域音频（裸 https: 或 *）"
  );
  assert.ok(
    sourcesOf("img-src").some((t) => t === "https:" || t === "*"),
    "CSP img-src 须放行任意 https 域封面（裸 https: 或 *）"
  );
});

// 防回归：已删功能不得回流（2026-12-17 残留清理固化；2026-12-25 补 feed-portals/open-app 消息）
// 只扫代码行（排除 // 注释——历史解释注释是合法的，记录"已移除"什么）
test("已删功能标识符不得回流（小宇宙 API/登录/评论/官方文字稿/cosmos 深链/伪装 UA）", () => {
  const files = ["app.js", "background.js", "feed_parser.js", "feed_search.js", "feed_discover.js", "app.html"];
  const codeOnly = files.map((name) => {
    const src = readFileSync(path.join(projectRoot, name), "utf8");
    return src.split("\n").filter((line) => !line.trimStart().startsWith("//") && !line.trimStart().startsWith("*")).join("\n");
  }).join("\n");
  const banned = [
    /episode_detail/, /episode_list\b/, /played_create/, /playback_progress_update/,
    /api\.xiaoyuzhoufm\.com/, /cosmos:\/\//, /Xiaoyuzhou\/2\.\d/,
    /loginWithSms/, /sendSmsCode/, /createQrLogin/, /pollQrLogin/,
    /loadComments|toggleCommentLike|commentAvatarUrl/,
    /export-official-transcript/, /requestJson|refreshToken|fetchApi\b/,
    // 2026-12-25 残留清理：无消费方的死消息分支（feedPortals 函数、open-app/feed-portals case）
    /feedPortals|feed-portals/, /case "open-app"/
  ];
  for (const pattern of banned) {
    assert.ok(!pattern.test(codeOnly), `已删功能标识符不得回流：${pattern}`);
  }
});

// 防回归：CSS 不得残留无 HTML/JS 引用的孤立 class（2026-12-17 残留清理固化）
test("app.css 无孤立 class（所有 class 选择器在 HTML/JS 中有引用）", () => {
  const css = readFileSync(path.join(projectRoot, "app.css"), "utf8");
  const htmlJs = ["app.html", "app.js", "background.js"]
    .map((name) => readFileSync(path.join(projectRoot, name), "utf8"))
    .join("\n");
  const classes = [...new Set([...css.matchAll(/\.([a-zA-Z_-][a-zA-Z0-9_-]*)/g)].map((m) => m[1]))];
  const orphans = classes.filter((cls) => !new RegExp(`\\b${cls.replace(/[-]/g, "\\-")}\\b`).test(htmlJs));
  assert.deepEqual(orphans, [], `app.css 存在无引用孤立 class：${orphans.join(", ")}`);
});

