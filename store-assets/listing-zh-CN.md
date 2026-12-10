# Chrome Web Store 发布文案

## 基本信息

- 名称：PodDesk 播客桌面
- 扩展 ID：`jgcegnegoifbcokpipkogolkmodkcceb`
- 主要语言：简体中文
- 类别：生产力工具
- 可见性：公开
- 发布方式：审核通过后自动发布
- 官方网站：https://github.com/crocodileone/xiaoyuzhou-desktop
- 支持网址：https://github.com/crocodileone/xiaoyuzhou-desktop/issues
- 隐私政策：https://github.com/crocodileone/xiaoyuzhou-desktop/blob/main/PRIVACY.md

## 简短说明

在独立桌面窗口中发现、订阅和播放播客（RSS 订阅源，无需登录平台账号），支持音频下载、本地或云端转写与 AI 总结。

## 详细说明

PodDesk 播客桌面将播客发现、订阅、播放和内容整理集中到一个独立的桌面窗口
中（macOS / Windows）。订阅与单集数据全部来自标准 podcast RSS，无需登录任何
播客平台账号。

主要功能：

- 浏览发现页、搜索节目和查看我的订阅
- 查看节目详情与单集列表
- 播放单集并调整进度和倍速
- 复制节目链接或单集链接
- 下载音频到浏览器下载目录
- 使用本地 Qwen3-ASR、Qwen API 或豆包 API 生成 Markdown 转写稿
- 使用 Qwen、豆包、DeepSeek、Kimi 或 GLM 生成结构化 Markdown 总结
- 管理不同版本的 AI 总结 Prompt
- 工具栏图标播放控制：播放中 ▶ 角标、左键停止、右键菜单后退/停止/前进/退出

本扩展与任何播客平台官方无隶属、授权或合作关系。请遵守内容源站及所选 AI
服务商的使用条款，并仅处理你有权访问的内容。

本地文件、系统安全凭据（macOS Keychain / Windows DPAPI）、本地 Qwen3-ASR
和绝对路径保存功能依赖可选的 Native Host。商店安装完成后，请按照开源项目
README 安装本地助手：

https://github.com/crocodileone/xiaoyuzhou-desktop

隐私说明：

- RSS 订阅列表、播放进度与扩展设置保存在 Chrome 扩展本地存储中
- API Key 由 Native Host 保存到 macOS Keychain 或 Windows DPAPI
- 本地 Qwen3-ASR 不外发音频，也不会自动回退云端
- 只有用户主动执行转写或总结时，内容才会发送给所选 API 服务商
- 本项目开发者不运营收集扩展用户数据的后端服务器

源代码：

https://github.com/crocodileone/xiaoyuzhou-desktop

## 单一用途

在独立桌面窗口中浏览和播放用户通过 RSS 主动订阅的播客内容，并按用户主动
选择提供音频下载、ASR 转写和 AI 总结。

## 权限理由

### storage

保存扩展设置、RSS 订阅列表、播放进度、独立窗口尺寸和用户主动确认的隐私选项。

### windows

在点击扩展图标时创建或聚焦独立桌面窗口，并恢复用户上次使用的窗口尺寸。

### clipboardWrite

仅在用户点击复制按钮时，将节目链接或单集链接写入系统剪贴板。

### downloads

仅在用户点击下载音频时，将播客音频保存到 Chrome 默认下载目录。

### nativeMessaging

与用户主动安装的 Native Host（macOS / Windows）通信，用于目录选择、绝对路
径文件写入、系统安全凭据（Keychain / DPAPI）读写、本地 ASR 和用户配置的
AI API 调用。

### storage

### unlimitedStorage

取消 Chrome 扩展本地存储的配额上限。RSS 订阅会保存完整单集列表（含节目单集介绍），订阅数量较多时默认配额（约 10MB）会耗尽，导致新增订阅失败。该权限仅扩大本地存储上限，不改变任何数据的收集与用途。

### contextMenus

工具栏图标右键菜单：提供播放控制入口（后退 10 秒、停止、前进 30 秒、退出）。
仅用于显示菜单项与响应用户点击，不读取或收集任何页面或用户数据。

### 主机权限

使用 `<all_urls>`：核心功能是拉取用户主动订阅或粘贴的 RSS feed、封面及音频内容。
这些资源分布在任意域名（各播客托管平台与 CDN），域名白名单无法穷举。扩展仅向
用户主动订阅的 feed/音频域名发起网络请求，不向网页注入脚本、不采集浏览数据。

### 远程代码

本扩展不使用远程代码。所有 JavaScript 均包含在扩展安装包内，不使用 `eval`、
动态代码执行或外部脚本。

## 数据披露

勾选：

- 身份验证信息：用户主动提供的 ASR / AI 总结 API Key（由 Native Host 保存到
  系统安全凭据，仅用于所选服务商接口鉴权）。
- 网站内容：用户主动订阅的 RSS feed、节目、单集、封面、音频地址、音频内容、
  转写稿和总结所需文本。

不勾选个人身份信息（无需登录，不收集手机号等个人信息）、健康、财务、个人通讯、
位置、网络记录和用户活动。本扩展不监控用户访问的网页，不记录鼠标、滚屏或击键，
也不做行为分析。

数据使用限制：

- 不出售或出租用户数据。
- 不将用户数据用于广告、营销或信用判断。
- 不向数据经纪商提供用户数据。
- 不使用远程托管代码。
- 仅在用户主动操作时向其订阅的 RSS feed 源站、ASR 或 AI 服务商发送完成该功
  能所需的数据。

确认勾选：

- 不会出于已获批准的用途之外的用途向第三方出售或传输用户数据。
- 不会为实现与产品单一用途无关的目的而使用或转移用户数据。
- 不会为确定信用度或实现贷款而使用或转移用户数据。

隐私权政策网址：

https://github.com/crocodileone/xiaoyuzhou-desktop/blob/main/PRIVACY.md

## 商店审核备注

本扩展的发现、搜索、订阅、节目详情和播放功能直接运行在扩展中。绝对路径下载、
系统安全凭据、ASR 和 AI 总结需要用户另行安装开源 Native Host。Native Host
源码和安装说明位于：

https://github.com/crocodileone/xiaoyuzhou-desktop

审核人员可直接检查未压缩的 `background.js`、`app.js`、`app.html` 和
`app.css`。扩展不包含混淆代码、远程 JavaScript、`eval` 或动态代码执行。

## 测试说明

1. 安装后点击工具栏图标：未播放时打开独立桌面窗口；播放中点击则停止播放
   （图标显示 ▶ 角标）；右键图标弹出播放控制条（后退/停止/前进/退出）。
2. 全程无需登录任何平台账号，也没有测试密码：“发现”页直接加载播客推荐
   （公开 iTunes 目录 API），“搜索订阅”可粘贴任意标准 RSS 地址添加订阅。
3. 在“我的订阅”进入节目详情并查看单集列表，播放任一单集。
4. 点击“下载音频”可使用 Chrome 默认下载目录验证基础下载能力。
5. “设置”页可检查 ASR Provider、AI Provider、Prompt 和保存目录配置。绝对
   路径、系统安全凭据、本地 Qwen3-ASR、云端 ASR 与 AI 总结依赖用户另行
   安装的开源 Native Host，并需要用户自己的 API Key。
6. Native Host 源码和安装说明：
   https://github.com/crocodileone/xiaoyuzhou-desktop

本扩展不包含开发者后端，也不要求任何账号：发现、订阅、播放和下载等基础
功能开箱即用；仅绝对路径、ASR 与 AI 总结依赖用户另行安装的 Native Host。
