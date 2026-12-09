import test from "node:test";
import assert from "node:assert/strict";
import { backgroundHarness } from "./app_harness.mjs";

// 回归：app.js 的 send() 把 payload 扁平展开进消息（{ type, ...payload }，没有 payload 键），
// 而 background.js 的 feed-* 处理分支曾按 message.payload 取值（恒为 undefined），导致
// url/query/appleUrl 等全部丢失——发现页订阅报「订阅地址无效」、搜索报「搜索词不能为空」等。
// 本测试用「send() 实际产出的扁平消息」直接驱动真实 handleMessage，守住取参契约。
// 注：harness 沙箱无真实网络/AbortController，走到网络层必抛错；关键断言是「不再是丢参错误」。
const FLAT_CASES = [
  { name: "feed-add", msg: { type: "feed-add", url: "https://example.com/feed.xml" }, lostErr: "订阅地址无效" },
  { name: "feed-remove", msg: { type: "feed-remove", url: "https://example.com/feed.xml" }, lostErr: "订阅地址无效" },
  { name: "feed-search", msg: { type: "feed-search", query: "播客" }, lostErr: "搜索词不能为空" },
  { name: "feed-resolve-mirror", msg: { type: "feed-resolve-mirror", appleUrl: "https://podcasts.apple.com/cn/podcast/id1" }, lostErr: "无效的 Apple 播客地址" }
];

test("feed-* 处理分支按 send() 扁平契约取到参数（回归 message.payload 丢失）", async () => {
  for (const { name, msg, lostErr } of FLAT_CASES) {
    const { sandbox } = backgroundHarness();
    let err = null;
    try { await sandbox.handleMessage(msg); } catch (e) { err = e; }
    // 修复前：err.message === lostErr（参数丢失，在校验/入口层就抛错）。
    // 修复后：参数送达，流程进入后续阶段（harness 无网络必抛错），但不再是 lostErr。
    assert.ok(err, `${name} 应进入后续流程（harness 无真实网络，必然抛错）`);
    assert.notEqual(err.message, lostErr, `${name} 不应再报「${lostErr}」——扁平消息的参数应已送达`);
  }
});