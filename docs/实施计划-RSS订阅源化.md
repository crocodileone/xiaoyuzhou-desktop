# 实施计划：xiaoyuzhou-desktop 改写为 RSS 订阅源式

> 状态：**已定夺，开工**（2026-12-09）。日期：2026-12-09。
>
> **用户定夺记录**：
> - C-1 全砍登录系功能（评论/云同步/历史回写/收件箱），本地 storage 替代 —— ✅ 明确选定
> - C-2~C-6 用户未单独提出异议，按计划倾向执行（官方稿降级 ASR-only / 接受 15 集 / 公开镜像+自填兜底 / iTunes 搜索二期 / 项目改名）
> - 开发方式：开 `rss-rewrite` 分支，从阶段一做起，每阶段独立 commit 可回退
> 目标：把项目从「小宇宙 API 专用客户端」重构为「RSS 订阅源式播客客户端」，
> 根除小宇宙风控/封号风险，同时保留下载、ASR 转写、AI 总结等核心价值链。

---

## 0. 可行性验证结论（已实测，非推测）

| 验证项 | 结果 | 影响 |
|---|---|---|
| RSSHub 镜像 feed 字段 | ✅ 15 个 item，含 title/link/pubDate/description/guid + `<enclosure url>` + `itunes:duration` + `itunes:image` + `itunes:author` | 单集列表、音频、时长、封面、作者全部可得 |
| 音频直链匿名可访问 | ✅ `media.xyzcdn.net/*.m4a` 匿名 Range 请求返回 HTTP 206 audio/mp4 | 下载、ASR、播放都不需要登录 |
| 音频 CDN CORS | ✅ `Access-Control-Allow-Origin: *` | 扩展内播放/下载无障碍 |
| RSSHub 镜像 CORS | ⚠️ `access-control-allow-origin: rsshub.bestblogs.dev`（非通配） | 页面 fetch 可能被 CORS 拦；**解法：feed 抓取放 background.js（MV3 扩展页不受页面 CORS 限制）+ host_permissions 已覆盖 `*.xiaoyuzhoufm.com`，需追加镜像域名** |
| 官方 feed.xyzfm.space | ❌ IP 白名单 403（2026-11 起） | RSS 源必须走镜像或自建 RSSHub |
| 小宇宙网页版单集数上限 | ⚠️ 公开页只有最新 15 集 | 镜像 feed 同样只给 15 集（历史单集拿不到，见取舍 C-3） |

**结论：技术上行得通。** 核心依据是「音频 URL 是标准 RSS enclosure 字段」——
现有代码里 `audioOf()` 及下游下载/转写/总结链取的都只是「一个音频 URL」，
把 URL 来源从小宇宙 API 换成 RSS 解析后，**下游零改动**。

---

## 1. 现有代码盘点（改动面依据）

### background.js 消息路由（handleMessage，L999-1058）分类

| 类别 | 消息类型 | 处置 |
|---|---|---|
| **登录/账号（砍）** | get-auth, logout, send-code, login, qr-create, qr-poll, qr-cancel | 删除；qr.js 整文件删除 |
| **小宇宙 API（替换）** | api（fetchApi → requestJson → 18 个 endpoint） | 替换为新的 `feed-api` 消息组（见 §2） |
| **设置（保留/微调）** | get-settings, update-settings, get-summary-history, set-audio-volume, set-subscription-order | 保留；订阅排序改为本地 RSS 列表排序 |
| **价值链（原样保留）** | download-audio, transcribe-audio, export-official-transcript*, get-native-host-status, save-asr-credentials, save-summary-credentials, import-summary-transcript, summarize-transcript, choose-native-directory | 全部保留。*export-official-transcript 依赖小宇宙官方文字稿 API → 降级为可选（见取舍 C-2） |
| **窗口（保留）** | open-app | ~~保留~~ 2026-12-25 清理：消息分支无发送方已删；窗口打开实际走 chrome.action.onClicked → openAppWindow()（函数保留） |

### 其它文件处置

| 文件 | 处置 |
|---|---|
| `qr.js`（2297 行，扫码登录） | 整文件删除 |
| `dnr_rules.json` | 规则 #1（web-api 伪装头）删除；规则 #2 删除；**新增**镜像域名相关规则若需要（预计不需要，见 §2） |
| `native_host.py` | 保留全部；其中 L1726 音频下载 UA `Xiaoyuzhou/2.99.1(android 28)` 顺手改为诚实标识（遗留项一并清掉） |
| `app.js`（约 2800 行） | 最大改动面：删登录/评论/收件箱/历史回写渲染与逻辑；新增订阅管理页；播放/下载/转写/总结逻辑保留 |
| `app.html` | 删 login-dialog、评论/收件箱相关 DOM；新增「添加订阅」入口 |
| `episode_content.js` / `comment_utils.mjs` / `web_timestamp.js` | comment_utils 删；episode_content/web_timestamp 评估后定（若仅服务小宇宙页面结构则删） |
| `manifest.json` | host_permissions 追加 RSS 镜像域名；description/name 改为通用播客客户端；权限 declarativeNetRequest 可整体移除（不再需要改写头） |
| `tests/` | qr_login.test.mjs 删；playback_behavior/api_routes/extension_package 等按新结构改写 |
| `README.md` / `PRIVACY.md` | 重写：去掉小宇宙登录叙述，改为 RSS 订阅 + 本地存储 |

### 保留价值链的依赖确认

- `downloadEpisodeAudio()`（app.js L2095）：`audioOf(episode)` → `send("download-audio")` → Native Host 落盘。**输入只要 URL，与来源无关。** ✅
- ASR/AI 总结：走 Qwen/豆包/DeepSeek 等第三方 API + Native Host DPAPI 存 Key。**与小宇宙无关。** ✅
- 播放：`<audio>.src = audioOf(item)`。音频 CDN CORS `*`，扩展页播放无碍。✅

---

## 2. 新增 RSS 层设计

### 2.1 数据流

```
用户粘贴 RSS URL（或从 iTunes 搜索结果选）
  → background.js: fetch-feed（镜像域名在 host_permissions，无 CORS 问题）
  → DOMParser 解析 XML（background 是 MV3 扩展页，XML 可用）
  → 归一化为内部 Episode 结构 → chrome.storage.local 持久化
  → app.js 渲染列表/播放/下载（复用现有 UI 与价值链）
```

### 2.2 归一化数据结构（对齐现有 audioOf 消费方，最小改动）

```js
// Feed（订阅）
{ url, title, author, image, description, link, lastBuildDate, addedAt }
// Episode（单集）——字段名刻意贴近小宇宙 API 返回形，减少下游改动
{ id: guid, feedUrl, title, link, pubDate, description,
  duration: itunes:duration,        // "2710" 秒或 "0:45:10"，统一转秒
  image: itunes:image,
  media: { source: { url: enclosure.url, type: enclosure.type } },  // audioOf() 原样可吃
  played: false, playPosition: 0 }  // 本地进度（替代原小宇宙 playback-progress API）
```

### 2.3 RSS 解析要点（参照 Kasts UpdateFeedJob 的字段取舍，JS 重写）

- 必取：`item.title / link / guid / pubDate / description / enclosure(url,type) / itunes:duration / itunes:image`
- 频道级：`channel.title / link / description / image / language`
- HTML 实体解码（description 里是 `&lt;img ...&gt;` 转义 HTML，需反转义后渲染或清洗）
- `itunes:duration` 三种格式兼容：秒数字符串 / `HH:MM:SS` / `MM:SS`
- 增量更新：按 guid 去重；`lastBuildDate` 未变则跳过解析（省流量，Kasts 用 lastHash 同理）

### 2.4 订阅源获取策略（三档，可并存）

| 档 | 来源 | 适用 |
|---|---|---|
| A（默认） | 用户粘贴任意标准 RSS URL | 通用；屠龙之术 = `https://rsshub.bestblogs.dev/xiaoyuzhou/podcast/<pid>` |
| B（辅助） | iTunes Search API（`itunes.apple.com/search?media=podcast`）取 feedUrl | 发现/搜索替代小宇宙 discovery（Kasts/Grover 同款，公开 API 无风控） |
| C（可选） | 自建 RSSHub 实例 | 想摆脱第三方镜像依赖时的后手（需 Docker/Node，本期不做） |

### 2.5 刷新机制

- `chrome.alarms` 定时（默认 30 分钟，可设置）fetchAll；手动刷新按钮保留
- 同 host 串行抓取（学 Kasts fetchFeedsJob 的防 ban 注释：同域并发易被临时封）

---

## 3. 取舍分析（定夺核心，逐项给倾向）

### C-1 评论 / 订阅云同步 / 收听历史回写 / 收件箱 —— 全砍还是保留可选？

- **保留的代价**：必须继续调小宇宙私有 API + 登录 → 风控风险原样回来（光锥已死给你看），
  且「诚实 UA 也不被允许」——等于白改。
- **砍掉的代价**：功能缩水，但换来的是一身轻 + 零风险。
- **本地替代**：已读/未读、播放进度、收藏 → chrome.storage 本地记录（Kasts 也全本地）。
  损失的是「跨设备同步到手机小宇宙 App」。
- **倾向：全砍，本地化替代。** 若日后真想要同步，可走 gpodder.net 协议（Kasts 支持，开放标准，
  非小宇宙私有 API），但那是二期。

### C-2 小宇宙官方文字稿导出（export-official-transcript）—— 砍还是降级？

- 官方文字稿走小宇宙 API（要登录），RSS 里没有。
- **降级方案**：保留按钮但改为「仅 ASR 模式」——没有官方稿就自动走 Qwen/本地 ASR 转写。
  现有代码本来就支持「没有官方稿时切换 ASR」，改动极小。
- **倾向：降级为 ASR-only，不保留 API 依赖。** 官方稿质量更好但绑定登录，不值。

### C-3 历史单集只有 15 集 —— 接受还是想办法？

- 小宇宙公开页/镜像 feed 都只给最新 15 集（xyz2rss 项目文档证实：`/v1/episode/list` 是创作者后台接口，匿名 401）。
- **选项 a**：接受 15 集（对新订阅者够用——反正都是听新的）。
- **选项 b**：老听众用 Grover 补历史（Grover 订阅时能拉到 iTunes 登记的全量 feed……但官方 feed 现在 403，此路也断）。
- **选项 c**：自建 RSSHub 常驻实例，首次全量抓取后本地缓存（工程量最大，二期）。
- **倾向：一期接受 15 集**，UI 上注明「仅显示最近 15 集」。这是小宇宙生态的硬限制，不是本项目的缺陷。

### C-4 镜像依赖（rsshub.bestblogs.dev 是第三方）—— 依赖还是自建？

- 依赖第三方：零成本，但有延迟/失效/停服风险（bestblogs 是社区实例）。
- 自建：稳定，但要维护一个 RSSHub 实例（Node/Docker）。
- **倾向：一期依赖公开镜像 + 支持用户自填任意 RSS URL（A 档兜底）**。
  镜像挂了用户可以换别的镜像或自建，代码不锁死单一域名（host_permissions 用 `*://*/` 下的具体域名白名单，设置页可加）。

### C-5 iTunes 搜索要不要做？

- 做了：有「发现/搜索」体验，替代砍掉的小宇宙 discovery；iTunes API 公开、无风控、Kasts/Grover 都在用。
- 不做：纯手动粘 RSS，最简。
- **倾向：做，但放二期。** 一期先把订阅→播放→下载→转写→总结主链跑通。
- **已落地（2026-12-09，用户要求把国内主要订阅源都加进搜索备选）：**
  数据层先行（`feed_search.js` + `feed-search` 消息；`feed-portals` 独立消息 2026-12-25 清理已删，门户目录由 feed-search 结果内联 portals 字段返回），UI 入口留阶段二。
  覆盖的源：① 粘贴即识别（RSS 地址/小宇宙节目页→RSSHub 镜像/喜马拉雅专辑→官方 `.xml`）；
  ② iTunes Search/lookup API（实测「屠龙之术」反查成功，返回 feed.xyzfm.space 会被标注
  blocked 并提示走镜像）；③ 人工入口目录（Neodb / getpodcast.xyz / xyz2rss / RSSHub Radar）。
  单测 19 个（fixture 化，不联网）。喜马拉雅 `.xml` 接口实测返回 204（专辑 12345678 不存在），
  真实专辑可用性待 UI 阶段抽几个真节目验证。

### C-6 项目定位改名 —— 还叫「小宇宙桌面版」吗？

- 改成通用 RSS 客户端后，绑小宇宙的名字名不副实，且 manifest 商店审核/用户预期都会乱。
- **已定夺（2026-12-09）：更名「PodDesk 播客桌面」**。manifest name/short_name/description、
  app.html 标题、README、PRIVACY 已同步更新；GitHub 仓库名待用户在网页端改为一致。
  代码内部标识（`com.xiaoyuzhou.desktop` Native Host、`xyz*` 存储 key）留到阶段三统一清理。

---

## 4. 分步实施（每步可独立验证、可回退）

### 阶段一：RSS 数据层（不动 UI，先通数据）
1. 新建 `feed_parser.js`：DOMParser 解析 + 归一化 + duration 格式兼容 + 单元测试（拿屠龙之术真实 feed 做 fixture）
2. background.js 新增消息：`feed-add` / `feed-remove` / `feed-list` / `feed-refresh` / `episodes-list`；storage 持久化
3. manifest host_permissions 追加镜像域名（或设置页可配）；移除 declarativeNetRequest
4. **验证**：node 单测 + 手动在 background console 加订阅看解析结果

### 阶段二：UI 切换（砍登录系，加订阅管理）—— ✅ 已完成（2026-12-09，commit b5e4fec）
5. ~~app.html/app.js：删 login-dialog、qr、评论、收件箱、历史回写、发现页（小宇宙 API 版）~~ ✅
6. ~~新增「我的订阅」页：添加（粘 URL）/ 删除 / 刷新 / 排序~~ ✅（拖拽排序简化为列表序，订阅 key 改 feedUrl）
7. ~~单集列表页改吃本地 Episode 结构；播放/队列/下载/转写/总结按钮原样挂回~~ ✅
8. ~~本地进度/已读记录（storage）替代 playback-progress API~~ ✅（playedAt 单字段 + 5s 节流落盘 + pause/pagehide 兜底，借鉴 AntennaPod）
9. **验证**：~~chrome://extensions 加载已解压扩展，实测屠龙之术~~ ⚠️ 单测/语法/回归 55/55 通过；**真机加载实测仍待用户做**（数据层真实抓取路径未在 Node 环境验证）
- 附加完成：feed_discover.js 热点模块（iTunes 关键词池随机 10 + 榜单可选增强，11 单测）；
  测试 harness 注入可控 Date（构造器+clockOffset）；playback_behavior 8 用例重写为本地行为；
  设置页砍 api-mode/proxy 高级面板；文字稿统一 ASR（C-2）；目录默认名改 PodDesk；
  native-host-help 链接指向本 fork；全项目"小宇宙"字样只剩说明性文字。

### 阶段三：价值链收尾 + 清理—— 🔶 部分完成
10. ~~export-official-transcript 降级为 ASR-only（C-2）~~ ✅（函数已删，exportEpisodeTranscript 直走 transcribeEpisodeAudio）
11. ~~native_host.py UA 改诚实标识~~ ✅（官方文字稿导出死代码连同 Xiaoyuzhou/2.99.1 UA 已整体删除；音频下载不再发小宇宙 Referer/伪装浏览器 UA——实测 xyzcdn 对任意 UA 均返回 200，改为诚实标识 PodDesk/1.0，2026-12-09 残留清理）；~~删 qr.js、comment_utils.mjs 等死文件~~ ✅（commit cbce46a）
12. ~~tests/ 按新结构改写~~ ✅；~~README/PRIVACY 重写~~ ✅（commit 47a0df3）；~~manifest name/description 更新（C-6）~~ ✅
13. **验证**：~~README 的「开发检查」全跑~~ ⚠️ node --check/json.tool/测试套件已跑通；py_compile 本机无 Python 解释器未验（改动为纯删除，风险低）

### 阶段四（二期，可选）：发现与同步
14. iTunes Search 搜索订阅（C-5）
15. gpodder.net 同步（跨设备，开放协议）
16. 自建 RSSHub 指引文档（C-4 兜底）

### 回退方案
- 每阶段独立 commit；阶段二前旧功能完整可用，随时可停。
- 建议新分支 `rss-rewrite` 开发，main 保留现状。

---

## 5. 风险与未决项（如实列）

| # | 风险/未决 | 说明 |
|---|---|---|
| R-1 | 镜像 feed 字段质量不可控 | bestblogs 实例若改解析策略，字段可能变；解析层要做容错（缺 duration/image 不报错） |
| R-2 | 15 集上限（C-3） | 硬限制，一期接受 |
| R-3 | description 内嵌 HTML | 小宇宙 feed 的 description 是转义 HTML（含 `<img>`），渲染要清洗或白名单，防 XSS |
| R-4 | 音频直链时效性 | 未实测 URL 是否长期有效（xyz2rss 文档称改写后的直链支持 Range 且稳定，但无官方承诺）；失效时重新拉 feed 即可自愈 |
| R-5 | 改名（C-6）影响已有用户 | fork 仓库若已有人用旧名，README 要写迁移说明 |
| U-1 | **待用户定夺**：C-1~C-6 六项取舍 + 新项目名 + 是否开分支动手 | 本计划不含任何代码改动 |
