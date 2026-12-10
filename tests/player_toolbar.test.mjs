import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { appHarness, backgroundHarness, episode, settle } from "./app_harness.mjs";

// 工具栏图标播放控制（2026-12-10，用户定夺）：
//   - 播放中工具栏图标显示 ▶ 角标（storage.session 为播放态唯一真相源，抗 SW 重启）；
//   - 左键：播放中→停止；未播放→打开应用窗（原行为）；
//   - 右键（contexts:["action"]）：后退 10 秒 / 停止 / 前进 30 秒 / 退出（关应用窗）；
//   - 命令经 runtime 广播 player-command 给应用窗口 app.js 执行；
//   - 应用窗关闭（音频随窗销毁）→ background 清播放态并收起角标。

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const readSource = (name) => readFileSync(path.join(projectRoot, name), "utf8");
const backgroundSource = readSource("background.js");
const appSource = readSource("app.js");
const manifest = JSON.parse(readSource("manifest.json"));

test("manifest 声明 contextMenus 权限（右键控制条所需）", () => {
  assert.ok(manifest.permissions.includes("contextMenus"), "permissions 应含 contextMenus");
});

test("player-state 上报：写 storage.session 并切换 ▶ 角标", async () => {
  const h = backgroundHarness();
  await settle();
  assert.ok(h.badges.includes(""), "加载时应先收起角标");
  await h.sandbox.handleMessage({ type: "player-state", playing: true });
  assert.equal(h.stored.poddeskPlaying, true);
  assert.equal(h.badges.at(-1), "▶");
  await h.sandbox.handleMessage({ type: "player-state", playing: false });
  assert.equal(h.stored.poddeskPlaying, false);
  assert.equal(h.badges.at(-1), "");
});

test("左键：播放中停止；未播放打开应用窗", async () => {
  const h = backgroundHarness();
  await settle();
  assert.equal(h.actionClickListeners.length, 1, "应注册一个左键监听");
  const click = h.actionClickListeners[0];
  h.stored.poddeskPlaying = true;
  assert.equal((await click()).command, "stop", "播放中左键应广播停止");
  h.stored.poddeskPlaying = false;
  await click();
  assert.equal(h.stored.desktopWindowId, 99, "未播放左键应打开应用窗并记录窗口 ID");
});

test("右键控制条：四个菜单项各自广播正确命令；退出关窗", async () => {
  const h = backgroundHarness();
  assert.equal((await h.sandbox.handlePlayerContextClick({ menuItemId: "player-back10" })).command, "seek-back-10");
  assert.equal((await h.sandbox.handlePlayerContextClick({ menuItemId: "player-stop" })).command, "stop");
  assert.equal((await h.sandbox.handlePlayerContextClick({ menuItemId: "player-forward30" })).command, "seek-forward-30");
  h.stored.desktopWindowId = 42;
  assert.equal((await h.sandbox.handlePlayerContextClick({ menuItemId: "player-exit" })).command, "exit");
  assert.equal(await h.sandbox.handlePlayerContextClick({ menuItemId: "不存在的项" }), undefined, "未知菜单项应无操作");
});

test("应用窗接收 player-command：停止暂停、前进后退移动进度并夹住边界", async () => {
  const h = appHarness();
  const item = episode("A");
  h.cache(item);
  await h.start(item);
  await settle();
  assert.equal(h.audio.paused, false, "前置：应处于播放中");
  h.emitRuntime({ type: "player-command", command: "stop" });
  assert.equal(h.audio.paused, true, "停止命令应暂停播放");
  await h.audio.play();
  await settle();
  h.audio.currentTime = 100;
  h.emitRuntime({ type: "player-command", command: "seek-forward-30" });
  assert.equal(h.audio.currentTime, 130, "前进 30 应加 30 秒");
  h.emitRuntime({ type: "player-command", command: "seek-back-10" });
  assert.equal(h.audio.currentTime, 120, "后退 10 应减 10 秒");
  h.audio.currentTime = 5;
  h.emitRuntime({ type: "player-command", command: "seek-back-10" });
  assert.equal(h.audio.currentTime, 0, "后退越过零点应夹到 0");
});

test("播放态端到端：audio play/pause 上报到 background 并切换角标", async () => {
  const h = appHarness();
  const item = episode("A");
  h.cache(item);
  await h.start(item);
  await settle();
  assert.equal(h.backend.stored.poddeskPlaying, true, "起播应上报播放态");
  assert.equal(h.backend.badges.at(-1), "▶");
  h.audio.pause();
  await settle();
  assert.equal(h.backend.stored.poddeskPlaying, false, "暂停应上报停止");
  assert.equal(h.backend.badges.at(-1), "");
});

test("工具栏播放控制接线完整（防回归）", () => {
  assert.match(backgroundSource, /contexts: \["action"\]/, "右键菜单应挂在工具栏图标");
  assert.match(backgroundSource, /chrome\.contextMenus\.onClicked\.addListener/, "应监听右键菜单点击");
  assert.match(backgroundSource, /chrome\.action\.onClicked\.addListener\(async/, "左键应先查播放态");
  assert.match(backgroundSource, /broadcastPlayerCommand\("stop"\)/, "播放中左键应停止");
  assert.match(backgroundSource, /chrome\.storage\.session\.remove\(PLAYING_KEY\)/, "关窗应清播放态");
  assert.match(appSource, /message\?\.type !== "player-command"/, "应用窗应接收 player-command");
  assert.match(appSource, /send\("player-state"/, "应用窗应上报播放态");
});