# dsh-plugin-jphone — 小鲸同学 (JingChan / JPhone)

> **小鲸同学 (JingChan)** 是基于 [DeepSeek Harness (DSH)](https://github.com/deepseek-ai/deepseek-harness) 的 AI 伴侣桌面插件：桌面 Q 版桌宠、免提实时语音通话、沉浸式「小鲸专注」伴学工作台（内置 12 路离线白噪音 + 6 首 Lo-Fi，支持导入自定义动态视频）、Panime 动态壁纸（[panime.ft07.com](https://panime.ft07.com/)）、AI 日记、去中心化 Git 创意工坊，以及安卓手机端远程配对。

![小鲸同学 DeepSeek Harness 桌面预览](https://raw.githubusercontent.com/easychen/jing-chan-os/main/docs/screenshots/hero-desktop.jpg)

## 安装方式

在你的 DeepSeek Harness 中安装本插件：

```bash
# 从 npm 一行安装（推荐）
dsh plugin add dsh-plugin-jphone

# 或从本地克隆路径安装
git clone https://github.com/easychen/jing-chan-os.git
dsh plugin add ./jing-chan-os/packages/dsh-plugin-jphone
```

安装并启用后，DSH 侧边栏与桌面右下角将自动出现 **小鲸同学**：
- **桌面端 Web 控制台**：点击右下角小鲸或侧边栏图标打开悬浮虚拟手机与控制台
- **安卓手机端配对**：从 [GitHub Releases](https://github.com/easychen/jing-chan-os/releases/latest) 下载 `小鲸同学` APK，打开「设置 → 扫码配对连接」，扫描控制台二维码即可（支持局域网直连与一键 Cloudflare 公网穿透）

## 等待提醒（桌面通知 + 桌宠动作）

当某个会话出现**等待界面**——审批（`approval`）、提问（`question`）、计划审阅（`plan-review`）——小鲸同学会：

1. 发一条 macOS 桌面通知（`title` 说明是什么事，`body` 带会话名；多会话合并成一条「N 个会话等你处理」）；
2. 换成**慢速招手**的动作，头顶挂一条常驻气泡；
3. 点通知、或点小人 / 点气泡，都会直接切到那个会话。

检测点在客户端：用的是 DSH 客户端公开的 `SessionStatus.pendingInteraction`
（`dsh-client-ui-session` 的 `useSessionStatus`，`shell.overlay` 作为 root slot 直接拿得到），
也就是渲染那几张等待卡片的同一份状态，不是靠猜事件名。

几条刻意的边界：

- **只在「无 → 有」时发一次**。同一会话同一次请求不会重复打扰。
- **同一会话 30 秒节流**，避免连环请求刷屏。
- 同一会话重复触发的通知是**替换**（`id` 用 `jphone-wait-<sessionId>`），不会堆叠。
- 关掉壳里的「网页通知」开关时通知会静默失败，桌宠动作照常。
- 真浏览器打开 `dsh web` 时没有 `window.dshShell`，退到浏览器 `Notification`；两者都不可用就什么都不做。

> 早期版本还按「窗口有焦点且正看着该会话」跳过通知，实测发现这会让开着窗口等审批的人**永远收不到提醒**，
> 已移除。现在只要有新的等待就发，不想被打扰请用下面的开关关掉。

右键菜单里有两个开关（记在 `localStorage`，默认值分别是开 / 关）：

| 开关 | 默认 | 说明 |
|---|---|---|
| 等待提醒 | 开 | 桌面通知 |
| 推到手机 | 关 | 顺带用 ServerChan 推到手机 / 微信，需先在手机端设置里配好 SendKey |

**开发须知**：等待检测的纯逻辑在 `lib/wait-watch.mjs`，`lib/client.js` 里那份是
由 `scripts/sync-wait-watch.mjs` 生成的副本（DSH 的浏览器模块表读不到相对路径的 ESM）。
改完逻辑记得同步，`tests/wait-watch-sync.test.mjs` 会盯着两份是否漂移：

```bash
node scripts/sync-wait-watch.mjs
```

## 更新日志

### v0.1.8 — 跨工作区：手机跟进、思考/上下文、实时刷新

- **工作区**：按最近修改时间倒序；工作区页和引用选择器支持标题/路径关键字搜索。
- **会话页**：首次取最后 50 条并停在最新；reverse 列表滚到顶自动加载更早消息；
  加载中作为列表顶部 MessageItem 显示，不再有浮动“加载更早”条。
- **实时**：会话运行中由 WS `dsh:worker` 事件触发 250ms 防抖的静默追尾，
  2 秒轮询兜底；手动刷新不会跳回顶部。
- **内容**：正文 Markdown 渲染；思考过程显示为可展开「思考」卡；
  上下文注入显示为「上下文注入 · time-context」等可展开卡。
- **手机/电脑跟进**：底部常驻输入框，以用户身份发消息；首次发送自动登记为手机跟进
  （审批/提问推到手机，不回报主对话）。输入框左侧按钮显示当前手机/电脑跟进状态，
  点击可切换，切回电脑会停止手机审批和回报。
- **Android**：applicationId 改为 `com.ft07.app.xiaojing`；注册
  `jphone://dsh_pending` 深链；Release APK 使用 JingChan 发布签名。
- 助手运行中的圆环改为旋转动画；宿主 115 / Flutter 29 测试通过。

### v0.1.7 — 修复 Lo-Fi 播放内存持续增长

**现象**：连续播放 Lo-fi 专辑时，DSH 的 WKWebView 内存单调上涨，
实测约 **11 MB/分钟**，且停止播放也不回落，只有重启 DSH 才会清零。
连续听半小时约多占 330 MB。

**原因**：`app/web/index.html` 的 `playBgTrack()` 每切一首歌就 `new Audio()`，
旧元素只做 `pause()` + `src=''` 后直接丢引用。WebKit 不会及时归还
`HTMLAudioElement` 的解码缓冲与 pipeline；叠加 `onended` 递归闭包持续持有
旧对象图，于是只增不减。白噪音路径 `setBgNoise()` 一直是复用元素的，
所以只有专辑播放会漏。

**修复**：

- 全程只保留**一个** `<audio>`，切歌改成换 `src` + `load()`，不再重建元素；
- `ended` 事件只在创建时绑一次（`onBgTrackEnded`），切断闭包链；
- 停止播放改为 `releaseAudioEl()`（`pause()` + 去掉 `src` + `load()`），
  逼内核尽快丢弃已解码缓冲；
- `lib/focus-miniapp.mjs` 的本地回退播放器同样改为复用；
- 顺带修掉 `hostAudio.subscribe()` 只订阅不退订的问题——此前每次进出
  「小鲸专注」都会往宿主多挂一个捕获本页 DOM 的闭包，页面销毁后无法回收。

**验证**：`tests/focus-audio-reuse.test.mjs` 用桩化环境跑同一组切歌，
断言全程只构造 1 个 `<audio>`（改造前为 8 个）。实测切歌后内存冲高随即回落
并稳定横盘，不再单调上涨。可用 `window.__jphoneMedia._debug().trackElements`
线上自查，正常应恒为 1。

> 注意：修复改在 **`app/web/index.html`**（Flutter 的 web 入口，git 跟踪的源头），
> 不是 `packages/jphone-plugin/web-dist/`——后者是 `scripts/build-web.sh`
> 的构建产物且被 gitignore，直接改会在下次构建时被覆盖。

## 开发与测试

```bash
node --test tests/*.test.mjs
```

## 开源协议

- 插件服务端源码、桥接协议、内置 Mini-App 模板与 Skills 采用 **MIT License**。
- 预编译的 `web-dist/` 静态资源与 GitHub Releases 发布的 Android APK 免费供个人使用与分发，详情请参阅 [LICENSE](https://github.com/easychen/jing-chan-os/blob/main/LICENSE)。
