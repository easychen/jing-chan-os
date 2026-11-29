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

## 开发与测试

```bash
node --test tests/*.test.mjs
```

## 开源协议

- 插件服务端源码、桥接协议、内置 Mini-App 模板与 Skills 采用 **MIT License**。
- 预编译的 `web-dist/` 静态资源与 GitHub Releases 发布的 Android APK 免费供个人使用与分发，详情请参阅 [LICENSE](https://github.com/easychen/jing-chan-os/blob/main/LICENSE)。
