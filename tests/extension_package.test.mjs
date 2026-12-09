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

