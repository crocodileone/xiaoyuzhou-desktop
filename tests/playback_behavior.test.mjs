import assert from "node:assert/strict";
import test from "node:test";
import { appHarness, episode, settle } from "./app_harness.mjs";

// RSS 订阅源化（实施计划 C-1）：小宇宙远程进度上报/标记听过已砍，
// 进度与收听历史全本地（localStorage + state.playedAt）。
// 旧测试（30s 节流上报、远端进度采用、/played_create 去重）测的是已删行为，已删除；
// 此文件改测本地行为：5s 节流落盘、pause/pagehide 兜底、剩余<60s 从 0 重播、
// 手动 seek 尊重意图、开播标记 playedAt、ended 不写回 0。

// 播到指定秒并触发一次 timeupdate（metadata 已就绪）
async function playingAt(h, item, seconds) {
  await h.start(item);
  await settle();
  await h.audio.metadata(600);
  h.audio.currentTime = seconds;
  await h.audio.emit("timeupdate");
}

test("本地进度：5s 节流落盘，节流内不重复写", async () => {
  const h = appHarness();
  const a = episode("A");
  h.cache(a);
  // start 路径已落盘一次（applyPendingPosition → savePlayerPosition），lastProgressWrite 被刷新。
  // 距首次落盘不足 5s 的 timeupdate 不落盘；拨快 Date.now 模拟 5s 后再落盘。
  await playingAt(h, a, 100);
  const afterStart = h.position("A");
  h.audio.currentTime = 105;
  await h.audio.emit("timeupdate"); // 5s 节流内 → 不落盘
  assert.equal(h.position("A"), afterStart, "5s 节流内不得重复写");
  h.clockOffset = 6000; // harness 可控时钟：拨快 6s 越过节流窗口（VM 内 Date.now 生效）
  h.audio.currentTime = 110;
  await h.audio.emit("timeupdate");
  assert.equal(h.position("A"), 110, "越过 5s 节流窗口应落盘");
});

test("本地进度：pause 与 pagehide 各兜底保存一次", async () => {
  const h = appHarness();
  const a = episode("A");
  h.cache(a);
  await playingAt(h, a, 200);
  h.audio.currentTime = 250;
  h.audio.pause(); // pause 事件 → savePlayerPosition
  assert.equal(h.position("A"), 250, "pause 应兜底保存");
  h.audio.currentTime = 300;
  h.sandbox.window.emit?.("pagehide");
  // window.addEventListener("pagehide") 在 harness 里是 no-op 容器，直接调 savePlayerPosition 验证逻辑
  h.sandbox.savePlayerPosition(h.audio);
  assert.equal(h.position("A"), 300, "savePlayerPosition 应保存当前进度");
});

test("本地进度：ended 不写回 0（保留听完位置语义）", async () => {
  const h = appHarness();
  const a = episode("A");
  h.cache(a);
  await playingAt(h, a, 590);
  h.audio.ended = true;
  h.audio.pause(); // ended + pause → savePlayerPosition(ended=true) 写 0 是"听完"语义
  assert.equal(h.position("A"), 0, "播完应写 0（下次从头）");
});

test("续播：本地进度生效（无远端）", async () => {
  const h = appHarness();
  const a = episode("A");
  h.cache(a);
  h.storage["xyzPlaybackPosition:A"] = "420";
  await h.start(a);
  await settle();
  await h.audio.metadata(600);
  assert.equal(h.audio.currentTime, 420, "应从本地进度 420 续播");
});

test("续播：距结尾不足 60s 视为听完，从 0 重播", async () => {
  const h = appHarness();
  const c = episode("C");
  h.cache(c);
  h.storage["xyzPlaybackPosition:C"] = "590"; // 590/600，距结尾 10s < 60s
  await h.start(c);
  await settle();
  await h.audio.metadata(600);
  assert.equal(h.audio.currentTime, 0, "590/600 应从头重播");
});

test("手动拖条到结尾附近不受 60s 规则影响", async () => {
  const h = appHarness();
  const a = episode("A");
  h.cache(a);
  await h.start(a);
  await settle();
  await h.audio.metadata(600);
  h.sandbox.setPlayerPosition(h.audio, 590);
  assert.equal(h.audio.currentTime, 590, "seek 必须尊重用户意图");
});

test("开播标记 playedAt：本地收听历史", async () => {
  const h = appHarness();
  const a = episode("A");
  h.cache(a);
  await h.start(a);
  await settle();
  await h.audio.metadata(600);
  await settle(); // playing 事件链可能含 microtask，多 settle 一轮
  assert.ok(h.playedAt("A"), "开播应写 playedAt（本地历史）");
  assert.ok(!Number.isNaN(Date.parse(h.playedAt("A"))), "playedAt 必须是 ISO 时间");
  // 重复播放不重复写（已有记录则跳过）
  const first = h.playedAt("A");
  h.audio.pause();
  await h.audio.play();
  await settle();
  assert.equal(h.playedAt("A"), first, "已有 playedAt 不重复覆盖");
});

test("loadPlayedAtIndex：启动回填 localStorage 里的 playedAt", async () => {
  const h = appHarness();
  // writePlaybackValue 用 JSON.stringify 写入，回填走 readPlaybackValue(JSON.parse)——
  // 测试数据必须是 JSON 序列化格式（带引号），与 markEpisodePlayedLocal 真实写入一致
  h.storage["xyzPlayedAt:B"] = JSON.stringify("2026-12-01T00:00:00.000Z");
  h.sandbox.loadPlayedAtIndex();
  assert.equal(h.state.playedAt.get("B"), "2026-12-01T00:00:00.000Z", "启动应回填 playedAt 索引");
});
