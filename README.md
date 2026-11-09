# 英语学习 · 划词卡（Chrome 扩展 + DeepSeek Harness 同步宿主）

在任意网页上**划词即发音、即翻译、一键收卡**，用**抽卡式间隔重复**复习；
词汇库与学习统计与本地 DeepSeek Harness 双向同步，AI 帮你补全释义、例句与完形填空。

```
┌──────────────── Chrome 扩展（MV3）────────────────┐        ┌──────── DSH 插件 ────────┐
│  划词浮层 · 发音 · 释义 · 整句翻译 · 收卡            │  HTTP  │  卡库权威存储            │
│  抽卡复习（翻卡/听音/完形/选择）· 统计 · 设置          │ ⇄ 本地 │  AI 语境释义 / 补卡       │
│  IndexedDB 本地副本 + 离线 outbox（离线可用）         │ 令牌   │  统计看板 · 安装引导       │
└──────────────────────────────────────────────────┘        └──────────────────────────┘
```

- **本地优先**：断网、DSH 没开也能查词（内置 5710 个 CET4/CET6 词条）、收卡、复习；恢复后自动补传。
- **双向同步**：记录级 last-write-wins + tombstone 删除 + 复习事件只追加，两端口径一致（有测试保证）。
- **零云依赖**：数据只在 `127.0.0.1` 与本机文件之间流动；AI 功能走你本机的 DSH 模型。

> **落地页**：https://dsh-wordloop.pages.dev/ （源码在 [docs/](docs/)，纯静态、零外部请求）
> 页面上的所有截图都由 `node tools/site-assets.mjs` 与 `node tools/panel-preview.mjs --site`
> **从真实界面生成**，不手画 mock —— 界面改了重跑这两条命令即可，宣传图不会与产品脱节。

---

## 目录结构

| 路径 | 说明 |
| --- | --- |
| `extension/` | Chrome MV3 扩展源码；`extension/dist/` 是 Chrome 实际加载的目录 |
| `dsh-plugin/` | DSH 常驻插件（宿主 `lib/index.js` + 面板 `client/client.js`） |
| `data/` | 卡库权威存储（`state.json` + `cards/*.json` + `events.jsonl`） |
| `docs/` | 落地页（Cloudflare Pages 发布目录，含真实界面截图与宣传片） |
| `video/` | 宣传片源码：确定性舞台 + 逐帧渲染 + 公式合成音频 |
| `tools/` | 构建、词表生成、安装脚本、测试与 E2E |
| `dsh-plugin/data-format.md` | **两端共享的数据契约**（改字段必须同步改两端 + 本文档） |

---

## 一、安装

### 1. DSH 插件（宿主 / 同步 / 面板）

#### 方式 A：从插件市场安装（推荐，换机器不用改路径）

```powershell
dsh plugin --profile desktop add dsh-wordloop
```

然后**重启 DSH**。数据目录由插件自己按工作区解析（见 [dsh-plugin/README.md](dsh-plugin/README.md#数据位置)），
不依赖任何本机绝对路径；想固定在某个目录，写 `<profile>/cordis.patch.yml` 的
`config.dataRoot` / `config.workspace` 即可。

> 注意：市场安装的 npm 包**不含** `extension/` 与 `tools/`，所以面板「设置与安装」里的
> 扩展加载目录会是空的：Chrome 扩展请按下面第 2 节从本仓库取 `extension/dist`。

#### 方式 B：用本仓库源码接入（开发态，改代码即时生效于重启后）

插件也可以按 profile 本地包方式装入 `desktop` profile：

```powershell
# 1) 目录（若未链接）；<仓库路径> 换成你 clone 下来的位置
New-Item -ItemType SymbolicLink `
  -Path "$env:USERPROFILE\.dsh\profiles\desktop\plugins\dsh-wordloop" `
  -Target "<仓库路径>\dsh-plugin"

# 2) profile package.json 需要
#    dependencies."dsh-wordloop" = "link:./plugins/dsh-wordloop"
#    dsh.profile.bundles 末尾加 "dsh-wordloop"

# 3) 生成 node_modules 链接
$node = "$env:USERPROFILE\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe"
& $node "$env:USERPROFILE\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\pnpm\bin\pnpm.mjs" install
```

**必须重启 DSH Desktop** —— 新增 bundle 无法热加载（客户端插件改动可在 GUI 刷新后热重载）。
**注意：改过 `dsh-plugin/lib/**` 后同样必须重启，重建 `plugins/` 符号链接是不够的**
（插件 fiber 不会因为文件变化而重载；实测会出现「部分路由是新版、部分还是旧版」的中间状态）。

重启后自检（改过宿主代码后请务必跑）：

```powershell
pwsh -File tools/verify-live.ps1
```

它判断三件事，退出码即结论（`0` 全通 / `2` 运行实例不是最新代码、需重启 / `1` 其它异常）：

1. 运行中的实例是不是最新代码（用新路由 `/selfcheck` 是否存在来判断）；
2. 面板（Electron GUI，Origin 是自定义 scheme `dsh-app://…`）能否读令牌**并访问数据路由**；
   典型故障是 `/token` 返回 200 而 `/cards` 返回 403 —— 那说明只有令牌端点放行了 GUI，
   其余路由仍是旧的严格同源判定；
3. 安全边界没被放宽误伤（网页跨源仍 403、扩展仍不能通过 HTTP 读令牌）。

也可直接看健康检查：

```powershell
Invoke-WebRequest http://127.0.0.1:19387/english-l/health -UseBasicParsing | Select-Object -Expand Content
```

应返回 `{"ok":true,"plugin":"english-learning",...}`，其中 `chrome` 字段会列出本机检测到的浏览器。
会话视图的 Tab 环里会出现 **📚 英语学习**。

### 2. Chrome 扩展

```powershell
$node = "$env:USERPROFILE\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe"
& $node tools/build-extension.mjs --zip --crx      # 产出 extension/dist（含 zip 与 crx3）
```

然后：

1. Chrome 打开 `chrome://extensions`
2. 右上角打开**开发者模式**
3. 点**加载已解压的扩展程序** → 选择 `<仓库路径>\extension\dist`
   （选 `extension\` 源码目录也可以 —— 两边内容一致、扩展 ID 相同；别选错成项目根目录）
4. 回到 DSH 面板「📚 英语学习 → ⚙️ 设置与安装」复制**配对令牌**
5. 扩展图标右键 → 选项 → 粘贴令牌 → **保存并测试** → 看到「已连接」

> 扩展 ID 由 `extension/manifest.json` 的 `key` 派生，**永久稳定**为
> `ecmkknhcmiofinhgkcnkbjkdkgdomcpg`。密钥在 `tools/keys/extension-key.pem`（请勿删除，
> 删了 ID 就会变，令牌白名单与安装脚本都要重做）。

#### 关于「一键安装」（策略强制安装）

`tools/install-to-chrome.ps1` 会**先做前置校验再动手**，绝不在校验失败时写注册表：

```powershell
# 只检查不写注册表
pwsh -File tools/install-to-chrome.ps1 -DryRun
```

**本机实测结论：策略路径不可用。** `HKEY_CURRENT_USER\Software\Policies\Google\Chrome`
整棵子树是写保护的（`Access is denied`，通常是安全软件或企业策略锁的），
所以脚本会直接打印「加载已解压」的四步引导并以退出码 0 结束 —— 这是**预期内的降级**，
不是脚本故障。要走策略安装需要：该注册表键可写 + Chrome 侧同时接受
`ExtensionInstallAllowlist` 与 `ExtensionInstallForcelist`（Chrome 137+ 对非商店来源默认阻断）。

---

## 二、使用

### 面板入口（三个，都是同一份界面）

| 入口 | 位置 | 何时可见 |
| --- | --- | --- |
| **侧栏图标**（主入口） | 左侧栏全局面板图标区，书本图形（order 30） | **始终** —— 包括打开新会话、没有会话时 |
| 同名主面板 | 点侧栏图标后占据中间主列 | 同上（由侧栏与 `main` 面板按 id 配对驱动） |
| 会话页签 | 会话视图的页签环 | 仅在已有会话时（无 Session 时不渲染页签环，所以不能只靠它） |

主面板里给「返回对话」，会话页签里给「独立面板」，两边一键互跳
（走 `ctx.layout.selectPanel()`）。窄栏（56px rail）下只显示图标，悬停有「英语学习」提示。

### 划词

| 操作 | 效果 |
| --- | --- |
| 选中单词后松开鼠标 | 弹出词卡：音标、美/英发音、中文释义、例句 |
| 选中整句 | 出整句中文翻译（走本机模型） |
| `Alt+Shift+T` | 立即对当前选区取词（也可在弹窗里整体开关划词） |
| `Esc` | 关闭词卡 |
| 词卡「＋ 收卡」 | 存入卡库（重复收同一词是更新而非新增） |
| 词卡「译整句」 | 用当前词所在的原句做语境翻译 |
| `Alt+Shift+R` | 打开整页复习 |
| 右键 → 查…并收进英语学习卡 | 不打开浮层，直接收卡 |

输入框、可编辑区域、黑名单域名内**不会**弹卡；单次选中超过 400 字符会被忽略。

### 抽卡复习

四种模式（弹窗或扩展设置里切换）：**翻卡**看词猜义 / **听音**听音辨词 / **完形**补全句子 /
**选择**四选一。评分 4 档：`1 重来`、`2 困难`、`3 良好`、`4 简单`（按钮上直接显示下次间隔预测）。

调度是 SM-2 简化版：新卡走「1 分钟 → 10 分钟」学习步后毕业为 1 天；
复习期按 `interval × ease` 增长，ease 夹在 `[1.3, 2.8]`；评「重来」进重学并把间隔减半。
每日新卡上限默认 30，另有 15% 的「抽卡惊喜位」混入已学卡。

「今天」的边界是**本地时区 04:00**（熬夜学习不会把记录算到第二天）。

### 面板抽卡页的操作与动画

| 操作 | 快捷键 | 说明 |
| --- | --- | --- |
| 显示答案 | `空格` / `Enter` | 翻面展开释义与例句 |
| 评分 | `1` `2` `3` `4` | 按钮上直接显示下次间隔预测；四档有颜色编码（红/橙/蓝/绿） |
| 上一张（返回） | `←` | 回到本轮上一张；若那张已评分过会直接摊开答案，并给出「撤销评分」 |
| 下一张（跳过） | `→` | 前进但不评分 |
| 撤销评分 | `U` / `Backspace` | **真的把 SRS 写回评分前的值**，并回退本轮计数（不是只改界面） |
| 发音 | `S` | 手动朗读当前卡 |
| 自动发音 | 卡片右上角开关 | 显示卡片时自动朗读；偏好存宿主 `data/settings.json`，重启仍生效 |

首尾有边界保护（第一张不能再「上一张」、最后一张不能再「下一张」）。

动画用 **Web Animations API**（零依赖）：换卡按方向侧滑入场、翻面有轻微 3D 俯仰、
答案区上浮淡入、四个评分按钮交错弹入、按下有回弹。系统开了「减少动态效果」时全部自动关闭。

> 为什么不用 GSAP：本插件坚持**零第三方运行时依赖**（客户端连 React 都由宿主提供）。
> 为几个过渡效果内联一份动画库不划算，WAAPI 是原生能力且能自动尊重系统的动效偏好。
> 另有一个坑记在代码里：动画结束必须 `cancel()`，否则 `fill:'both'` 会把 transform 钉死，
> 之后 CSS `:hover` 的位移全部失效（表现为「按钮悬停没反应」）—— 测试有断言守着。

---

## 三、数据与同步

- 权威存储在 DSH 侧：`data/state.json`（seq 游标 + 卡片元信息）、`data/cards/*.json`、`data/events.jsonl`。
- 扩展侧 IndexedDB 是本地副本，**先写本地**再同步，离线可用。
- 同步协议见 `dsh-plugin/data-format.md`：`POST /english-l/sync`，请求带 `since` 游标，
  响应含 `changes` / `staleIds` / `staleCards`。
- 合并规则：`updatedAt` 严格更大者胜；相等视为同一份数据重放（幂等，不算冲突）；
  输的一方以服务端版本为准并把 id 放进 `staleIds`。
- 删除是 tombstone（`deleted:true`），30 天后两端物理清除。
- 令牌：宿主首启生成 64 位 hex，存 `data/config.json`；请求头 `X-EL-Token`，
  恒定时间比较。面板可一键轮换（轮换后需在扩展里重新粘贴）。
  Origin 白名单：空 Origin / `chrome-extension://*` / 同源 → 放行，其余 403。

### 宿主路由一览

| 方法 | 路径 | 用途 |
| --- | --- | --- |
| GET | `/english-l/health` | 免鉴权健康检查（扩展用它探测宿主是否在线） |
| GET | `/english-l/pair` | 校验令牌 |
| GET | `/english-l/token` | 面板读令牌；`?rotate=1` 轮换（扩展读取会被 403，见下） |
| GET | `/english-l/selfcheck` | **需鉴权**自检：令牌有效 + 模型可用性 + 卡库规模。扩展的「测试连接」打这个 |
| POST | `/english-l/sync` | 双向增量同步 |
| GET | `/english-l/stats?days=30` | 统计聚合 |
| GET | `/english-l/cards` / `/english-l/card` | 卡列表 / 单卡（读、patch、delete、upsert） |
| POST | `/english-l/lookup` | 语境释义 / 整句翻译（模型不可用返回 503） |
| POST/GET | `/english-l/enrich` | AI 补卡任务（启动 / 轮询） |
| POST | `/english-l/import` | 批量导入单词 |
| GET | `/english-l/extension/{zip,crx,update.xml}` | 安装包 |
| GET | `/english-l/install-info` · `/english-l/installer.ps1` | 安装引导 / 生成安装参数 |
| GET/POST | `/english-l/settings` | 用户偏好（自动发音、口音），落盘 `data/settings.json`；只接受白名单键 |
| POST | `/english-l/log` · GET `/english-l/maintenance` | 扩展错误回传 / 清理 |

---

## 四、配置

profile 补丁层 `~/.dsh/profiles/desktop/cordis.patch.yml` 里 targeting 条目 `english-learning`：

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `dataRoot` | `<工作区>/english-learning/data` | 卡库目录（`null` 用默认） |
| `extensionDir` | `<项目根>/extension` | 扩展源码目录 |
| `extensionId` | 从 `dist/manifest.json` 的 `key` 派生 | 显式覆盖 |

扩展侧设置（选项页）：DSH 地址、配对令牌、发音口音、自动发音、默认复习模式、
划词黑名单、第三方整句翻译开关、每日目标、每日新卡上限、单次队列上限、惊喜位比例、
批量导入 / 导出（JSON、Markdown）/ 清理回收站 / 运行自检。

---

## 五、测试

```powershell
$node = "$env:USERPROFILE\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe"
& $node tools/test-all.mjs          # 六套全跑（含真实浏览器 E2E）
```

| 套件 | 覆盖 | 断言数 |
| --- | --- | --- |
| `extension/test/srs.test.mjs` | SM-2 调度、学习步、间隔夹紧、队列构建、跨天边界 | 56 |
| `extension/test/dict.test.mjs` | 查词管线：本地秒出、后台补全回填、并行、**延迟上限**、端点熔断、缓存优先级、词形回退 | 23 |
| `dsh-plugin/test/smoke.mjs` | 全部宿主路由、鉴权、Origin 策略（含 Electron `dsh-app://`）、同步协议（新增/增量/冲突/删除/事件幂等）、统计口径、LLM 降级与 JSON 重试、AI 补卡、CRX3 自校验 | 116 |
| `extension/test/sync.test.mjs` | 真实 `db.js` + 真实宿主端到端：推送/拉取/LWW 冲突回滚/离线补传/令牌失效 | 58 |
| `dsh-plugin/test/client.test.mjs` | 面板模块契约、槽位注册、桩渲染、令牌链路契约、源码卫生 | 32 |
| `tools/e2e-extension.mjs` | 真实 Chrome：`Extensions.loadUnpacked` 装载、SW 启动、依赖库与词表装载、浮层渲染与几何、来源标注、输入框不触发、Esc 关闭、截图 | 28 |

### 查词延迟（`dict.test.mjs` 实测，回归会守住）

| 场景 | 实测 | 说明 |
| --- | --- | --- |
| 我的卡命中 | ~0ms | 不进网络 |
| 内存缓存命中 | 1ms | SW 存活期内同词复用 |
| 内置词表命中 | 6ms | 覆盖 CET4/CET6，绝大多数划词走这条 |
| 需要联网（词典 + 宿主并行） | ~810ms | 串行时代是两者之和 |
| 最坏情况（来源全部超时） | ~1500ms | **硬上限**，超时就交付已有内容 |

改这条管线前请先读 `dict.js` 顶部那段注释：本地优先、后台补全、并行、总时长上限、
失败端点熔断——五条都是拿实测数字换来的，砍掉任何一条都会让划词变卡。

### 面板路由延迟（`smoke.mjs` 守住 < 250ms，`tools/bench-routes.mjs` 可复测）

| 路由 | 修复前 | 修复后 | 谁在关键路径上 |
| --- | --- | --- | --- |
| `/health` | **877–1047 ms** | **2.5–3.2 ms** | 面板头部状态、扩展 popup 检测 |
| `/install-info` | **2631 ms** | **2.3–2.9 ms** | 设置与安装页签 |
| `/cards`、`/stats` | 4–7 ms | 1.4–2.0 ms | 抽卡 / 词汇库 / 统计页签 |

慢的根因不是数据，而是 `detectBrowsers()` **为每个浏览器启动一次 PowerShell** 读
`VersionInfo`（每次约 1s）。Chrome/Edge 的 `Application` 目录下本就有一个以版本号命名的
子目录，读目录名即可（~1ms、零进程）。版本号只用于展示、不参与任何逻辑，因此这种取法足够。
现在有断言守着，退化成立即失败。

面板侧还有两条「切页签不要等」的机制（`client.js`）：

- **页签首次访问才挂载、之后常驻**（CSS 显隐切换）——切换是零请求零闪烁，首屏也不会被
  另外三个页签的请求拖慢；
- **GET 结果 5s 新鲜窗口 + 写操作整体失效**——重进面板直接出旧数据，且绝不会拿旧数据骗人
  （任何 POST 成功即清空缓存）。

其它工具：

```powershell
& $node tools/build-extension.mjs --zip --crx   # 构建 + CRX3 自校验
& $node tools/ext-id.mjs                        # 打印扩展 ID
& $node tools/syntax-check.mjs --dir extension\src   # 真实解析器语法检查
& $node tools/visual-check.mjs                  # 视觉验收：把扩展各页截到 tools/.e2e-shots/
& $node tools/panel-preview.mjs                 # **面板**抽卡页预览：量尺寸 + 出图（见下）
& $node tools/bench-routes.mjs                  # 宿主路由延迟基准（起真实 HTTP 测试宿主）
```

### 面板预览台（`tools/panel-preview.mjs`，已接进回归）

面板跑在 DSH 桌面端（Electron，scheme `dsh-app://`），**没有可用的截图入口**。所以这里用
**从 `client.js` 取出的生产 CSS 原文**（`__test.css`）在无头 Chrome 里渲染同样结构的 DOM，
量关键尺寸并出图 —— 把「看不见」变成「看得见、可断言」。它已经抓过两个真问题：

- 进度条误用统计图表的 `.el-bar`（`height:64px`，且定义在后面，把 4px 覆盖掉）→ 渲染成一个巨大的空盒子；
- 我的样式依赖宿主的全局 `box-sizing`（按键胶囊量出 21px 而非 18px）→ 现在在本插件子树内自带兜底。

复刻 DOM 会断言「用到的每个 `el-*` 类名都真实存在于源码里」，防止预览与实现漂移。
已作为第 6 套接进回归，面板布局退化会在测试里先暴露，而不是等用户截图。

### 界面设计（`extension/src/theme.css`）

弹窗 / 设置 / 复习页共用一套小型设计系统（品牌靛蓝渐变、8/12px 圆角体系、语义色软底徽章、
分段控件、明暗跟随系统）。划词浮层（content script）是独立的一套 shadow CSS，风格与
页面一致但完全隔离页面样式。DSH 面板走 `--dsw-alias-*` 主题变量，不引入自己的色板。

改版后想核对视觉效果，跑 `node tools/visual-check.mjs` 看 `tools/.e2e-shots/` 里的截图，
不用手动开浏览器。

### 落地页（`docs/`）

面向用户的宣传页。纯静态：一个 HTML + 一个 CSS + 一个 JS，**零外部请求**（不引 CDN、
不引外部字体），深色主题，移动端适配。

```bash
node tools/site-assets.mjs          # 生成首屏/窄屏/社交卡素材（真实扩展 + 真实文章页 + 真实查词）
node tools/panel-preview.mjs --site # 生成面板截图素材（WebP，与生产 CSS 同源）
node tools/site-check.mjs           # 静态闸门：引用完整性 / 大小写 / SEO / 可读性 / 文案真实性
node tools/site-preview.mjs         # 逐屏截图到 tools/.site-shots/，用来自查视觉效果
node tools/serve-site.mjs           # 本地预览（会同时打印局域网地址，手机可核对窄屏）
npm run site:deploy                 # 发布（Cloudflare Pages）
```

**发布：Cloudflare Pages**，生产地址 https://dsh-wordloop.pages.dev/ 。
选它而不是 GitHub Pages 的原因很实在：旧仓库（`bobostudio`）的 GitHub Actions 被平台禁用，而 GitHub Pages
的构建**同样跑在 Actions 基础设施上**（实测工作流零运行记录、Pages 构建列表为空），
所以只要 Actions 不恢复，`main:/docs` 那条路就发布不了。Cloudflare Pages 直传静态文件，
不依赖 Actions。配置见仓库根目录的 `wrangler.toml`（`pages_build_output_dir = "docs"`，零构建步骤）。

本地 `netlify.toml` 也一并备着 —— 想换托管时拖 `docs/` 文件夹到 Netlify Drop 即可，同样不需要 Actions。

几个刻意的取舍：

- **宣传图必须来自真实界面**。首屏那张是脚本启动真 Chrome、装载 `extension/dist`、打开一个
  真实排版的英文文章页、**在扩展的隔离世界里造真实选区并派发 mouseup**，走完整查词管线后截下来的。
  所以图上看到什么，产品里就是什么。截图前会把一条「已补全」的查词结果预置进扩展缓存，
  避免拍下「补全中…」这种半成品状态。
- **窄屏单独出图**。整图缩到 390px 宽时词卡会小到读不清，所以另出一张卡片特写，由 `<picture>` 切换。
- **社交卡是独立的 PNG 且用绝对 URL**。抓取器不解析相对路径，部分平台也不认 WebP；
  `og:image` 写相对路径等于分享出去没有缩略图 —— 而这一页的全部目的就是分享引流。
  这三条（绝对 URL / PNG / 文件存在）都有断言守着。
- **揭示动画是渐进增强**：默认完全可见，只有 JS 真跑起来才隐藏等待淡入 —— 脚本失败不会白屏。
  这个坑真踩过：预览里拍到过整屏空白，才发现「把内容藏在 JS 后面」有多脆。
- `tools/site-check.mjs` 已作为**第 8 套**接进回归（引用、SEO、图片尺寸、零外部资源、
  无 `window.prompt`、无假链接、命令与包名一致、宣传片完整性等 81 项断言）。

### 宣传片（`video/`）

38 秒、1920×1080、30fps 的产品片，成片见 https://dsh-wordloop.pages.dev/ 首屏下方。
整条链路是「**AI 写代码 → 画出画面 → 安排时间 → 配上声音 → 导出视频**」，
但比常见的"录屏"路子多做了一件关键的事：**每一帧都由代码算出来**。

```bash
npm run video:assets                    # ① 素材：真 Chrome + 真扩展 → 干净文章页 + 透明词卡
npm run video:audio                     # ⑤ 只重做音频
npm run video:build                     # 全链路：素材 → 音频 → 渲染 → 混流 → 校验 → 同步到落地页
npm run video:preview -- --only 2.6,15.4   # 只出几个关键帧看构图（改画面时的主要手段）
```

| 文件 | 作用 |
| --- | --- |
| `video/timeline.json` | **画面与音频共用的唯一时间线**（幕、时长、音效提示点） |
| `video/index.html` + `stage.css` + `stage.js` | 确定性舞台：`seek(t)` 现算每一帧的样式 |
| `video/render-frames.mjs` | 逐帧 seek → 截图 → **管道直喂 ffmpeg**（1152 帧不落盘） |
| `video/prepare-assets.mjs` + `matte.py` | 把真实界面拆成可编排图层（含**双背景抠图**出透明词卡） |
| `video/audio.py` | 96 BPM 配乐 + 15 种音效，全部由公式合成，不采样任何现成音频 |

> 片子的视觉语言**跟着落地页走**：页面改版后，同步 `video/stage.css` 顶部的设计变量
> （纸感底色 / 森林墨绿 / 宋体标题 / 硬偏移印刷投影）与各幕的编号小标即可，画面结构不用动。
> 分幕编号（01–07）也刻意与页面章节一一对应，所以这支片子相当于把落地页逐章"演"了一遍。

几个值得记下的取舍：

- **不用 CSS 过渡/动画**。录制要能随机访问任意时刻（先出关键帧审构图，再整片渲染），
  而 CSS 动画是"播放"语义、做不到跳帧。所以动效一律由 `t` 现算：第 137 帧永远同一张图。
- **词卡是抠出来的**，不是贴一张整页截图。`setDefaultBackgroundColorOverride` 在
  `captureBeyondViewport` 下不保证输出 alpha（实测得到 RGB），所以改用**双背景法**：
  黑底、白底各截一次，逐像素解 `a = 1-(B-A)/255`、`C = A/a` —— 连 box-shadow 的
  半透明投影都能正确还原，叠在深色底上不会出现灰边。
- **评分那排按钮自己画**。面板截图里自带的评分行用白底遮住（像素量得其在面板 CSS y≈470 处），
  换成我能精确编排的图例 —— 否则"四档依次点亮"只能是截图里的死像素。
- **统计数字与截图对齐**（18 / 6 天 / 86%）。左右对不上的细节，观众未必说得出，但会觉得"假"。
- **音频做了分段 RMS 检查**。我听不到成品，所以用数据确认全片有声、无静音段
  （10 段全部 −17～−23 dBFS），并归一化到 RMS ≈ −18 dBFS。
- **每帧 seek 后等两次 `requestAnimationFrame` 再截图**。少这一次等待会偶发拍到上一帧
  —— 渲染视频最典型的"鬼影"bug。

```bash
& $node tools/build-glossary.mjs                # 重建内置词表（需先跑 tools/fetch-cache.ps1）
pwsh -File tools/install-to-chrome.ps1 -DryRun  # 策略安装前置校验
```

### 已知测试环境限制（不是产品缺陷）

无头 Chrome（本机 154）下**浏览器级输入事件不可靠**：`Input.dispatchMouseEvent`
的点击会折叠选区，`Input.dispatchKeyEvent` 也唤不到隔离世界的监听器；
而主世界 `dispatchEvent` 的合成事件不会跨世界投递。
因此 E2E 用自检钩子调用 content script 的同一入口函数来验证**渲染与数据链路**，
「真实鼠标划词」请按下面的清单人工复核。

---

## 六、人工验收清单

- [ ] 1. `chrome://extensions` 加载 `extension/dist` 无报错；扩展 ID 为 `ecmkknhcmiofinhgkcnkbjkdkgdomcpg`
- [ ] 2. 选项页粘贴令牌 → 「保存并测试」显示「已连接」
- [ ] 3. 在新闻/博客页用鼠标划一个单词 → 浮层出现且贴合选区，音标正确，🔊 有声
- [ ] 4. 划一整句 → 出整句中文翻译（DSH 在线时）
- [ ] 5. 输入框里划词不弹卡；`Esc` 关闭；页面滚动浮层自动收起
- [ ] 6. 「＋ 收卡」→ 弹窗计数 +1；重复收同一词显示「已更新」而非新增
- [ ] 7. 复习 10 张（含 1 次「重来」）→ 结束页统计正确，间隔随评分变化
- [ ] 8. 关闭并重开 Chrome → 卡与进度都在
- [ ] 9. DSH 面板 Tab「📚 英语学习」五页数据与浏览器一致
- [ ] 10. 浏览器收卡 → 面板 ≤30s 或点 ⟳ 可见；面板改标签 → 浏览器同步后一致
- [ ] 11. **关掉 DSH** → 仍可查词/收卡/复习；**重开 DSH** → 自动补传无丢失
- [ ] 12. 面板「AI 补卡」→ 新词出现中文释义 + 例句 + 完形填空
- [ ] 13. 四种复习模式各跑一遍
- [ ] 14. PDF（`file://` 或网页内嵌）里划词正常

---

## 七、排障

| 现象 | 处理 |
| --- | --- |
| 面板没出现 | 确认 profile 的 `package.json` 里 `bundles` 与 `dependencies` 都加了 `english-learning`，`pnpm install` 过，且**重启过 DSH**（新增 bundle 不能热加载） |
| 点侧栏「英语学习」后中间一片空白 | 已修：客户端 `ctx` 是 Cordis 依赖代理，读**未在 `inject` 里声明**的服务会抛异常（不是返回 undefined）。面板因此一挂载就炸。现已声明 `layout`，并加了错误边界（渲染异常会把错误画在面板里而不是留空白）+ 自检信标（`data/extension.log` 记录 `panel-mounted` / `panel-render-error`） |
| 面板显示「缺少或无效的配对令牌」 | 面板拿不到令牌。宿主日志 `data/access.log` 会记下被拒的真实 Origin。GUI 是 Electron 应用（scheme `dsh-app`），所以 `/token` 用 `panelRequestAllowed()` 放行自定义 scheme + 空 Origin，只拒绝网页跨源 —— 见「设计取舍」 |
| 面板读不到令牌 | 直接从 `<数据目录>\config.json` 复制 `token` 字段值（面板里也给了这个路径） |
| 扩展显示「未配对」 | 面板复制令牌 → 选项页粘贴 → **保存并测试**（结果会显示在按钮下方；以前只写页面底部诊断框） |
| 点了“测试连接”没反应 | 已修：结果就地显示在按钮下方，并区分「宿主不可达 / 未填令牌 / 令牌无效（含长度提示）/ 成功」。选项页底部「运行自检」给完整报告 |
| 显示「已连接」但同步 401 | 已修：旧的「仅测试连接」打的是免鉴权 `/health`，令牌错也显示已连接（假阳性）。现在打需鉴权的 `/selfcheck` |
| 显示「令牌失效」 | 面板点过令牌轮换 → 重新粘贴新令牌 |
| 查词一直转圈 | 面板看 DSH 是否在运行；`/english-l/health` 应返回 200。国内网络直连 dictionaryapi.dev 可能超时，此时由宿主 LLM 兜底，需要模型可用 |
| 划词很慢 / 报“后台无响应（超时 …ms）” | 已优化：本地词表 6ms 秒出、网络并行、总时长硬上限。**改扩展后必须重新加载扩展 + 刷新页面**，否则跑的还是旧代码（旧版最坏会等 30s）。自查方式：词卡右下角现在会显示来源与耗时，例如「本地词表 · 补全中… · 6ms」 |
| 弹窗/设置/复习页**完全没有样式**（像纯文本） | 说明你加载的是旧版目录结构。现在 `extension\` 与 `extension\dist\` 内容一致、都能直接加载；在 `chrome://extensions` 里把旧扩展移除，重新加载 `extension\dist`（或 `extension`）即可 |
| 词卡显示「本地词表没有这个词」 | 该词不在内置 CET4/CET6 词表中，且直连词典与宿主 LLM 都不可用；可先在面板批量导入该词。注意：**「查不到」不会被缓存**，条件变好后重划即可 |
| 词汇库点「标签」按钮没反应 | 已修：Electron 渲染进程**没有实现 `window.prompt`**，点了等于点了空函数（`confirm` 同样不可靠）。现在标签是**卡片内联编辑器**（回车保存，逗号/空格分隔，清空即删标签），令牌轮换改成**两步确认**。测试里有「禁止任何原生对话框」的源码断言守着 —— 这类问题是静默失效，不守就会再犯 |
| 切页签要等、面板打开慢 | 已优化：宿主侧 `/health` 与 `/install-info` 从 0.9s / 2.6s 降到 ~3ms（不再为读浏览器版本号启动 PowerShell）；面板侧页签首次访问才挂载、之后常驻（切换零请求），GET 有 5s 新鲜窗口缓存。**宿主侧那一半要重启 DSH 才生效** |
| 扩展改了不生效 | `node tools/build-extension.mjs` 重新构建，再到 `chrome://extensions` 点该扩展的「重新加载」 |
| **宿主插件改了不生效** | 改 `dsh-plugin/**` 后**必须重启 DSH** —— 插件 fiber 不会热重载（删/重建 `plugins/english-learning` 符号链接也不够） |
| SW 启动就死 | 用 `node tools/e2e-extension.mjs` 抓真实原因（它会报 manifest / importScripts 错误） |
| 数据文件损坏 | 宿主会自动把坏文件改名成 `*.bad-<时间戳>` 并重建空库，日志里有 WARN |

扩展自身的错误日志：`data/extension.log`（扩展通过 `/english-l/log` 回传，
面板也会用同一端点写自检信标：`panel-mounted` / `panel-render-error` / `sidebar-icon-rendered`）；
令牌端点的访问与拒绝记录：`data/access.log`。

---

## 八、内置词表

`extension/src/lib/glossary.seed.json`：**5710** 个 CET4/CET6 词条（音标 + 中文释义 + 标签），
由 `tools/build-glossary.mjs` 从以下上游生成，仅生成时联网：

- CET4/CET6 词表：`mahavivo/english-wordlists` 的 `CET4_edited.txt` / `CET6_edited.txt`
- 释义与音标：`skywind3000/ECDICT` 的 `ecdict.csv`（下载约 63MB，流式扫描，不进内存）

重建：`pwsh -File tools/fetch-cache.ps1` → `node tools/build-glossary.mjs`。
另有 `glossary.fallback.json`（125 词精选）供体积敏感场景使用。

---

## 九、设计取舍（为什么这么做）

- **鉴权用独立配对令牌**，不复用 DSH 前端的会话令牌：插件路由 `/english-l/*` 本身不受
  前端令牌保护（受保护的是 `/api/*`），而扩展的 `Origin` 一定是 `chrome-extension://<id>`，
  `wechat-wb-ui` 那种 `sameOrigin` 严格检查会把它一刀切掉。所以改用
  「令牌恒定时间比较 + Origin 白名单 + OPTIONS 预检放行」。
- **扩展侧 service worker 是经典脚本 + `importScripts`**（不用 ESM SW），
  这样库文件（`self.EL*` 命名空间）能被 SW、content script、扩展页面**同时**复用，
  同一套逻辑只写一遍。
- **`window.__englishLearning` 自检钩子**：closed shadow root 让本页脚本读不到浮层 DOM，
  但页面本来就能通过几何命中发现宿主节点，暴露它不增加实质泄露；换来的是自动化测试与
  线上排障能力（控制台直接 `window.__englishLearning.shadow` 看内容）。
- **`ensureShadow` 只补字段、不新建对象**：早期版本整个替换该对象，把 `ready` 等状态抹掉，
  导致「初始化是否成功」不可观测 —— 这是 E2E 抓出来的真 bug。
- **`send()` 必须带超时**：MV3 的 SW 会休眠，消息可能永远不回调，不加超时会让整个功能静默卡死。
- **面板读令牌走自定义 scheme 白名单**：DSH 桌面版 GUI 是 Electron 应用，进程参数为
  `--standard-schemes=dsh-app --secure-schemes=dsh-app --cors-schemes=dsh-app --fetch-schemes=dsh-app`，
  它的 `Origin` 既不是 http(s) 也不是 `chrome-extension://`。所以 `/token` 不能沿用扩展 API 的
  严格同源判定，而要放行「非 http(s) 的自定义 scheme + 空 Origin」，只拒绝网页跨源
  （http(s) 非同源且非回环）+ `Sec-Fetch-Site: cross-site`。被拒的来源会记进
  `data/access.log`，便于下次一眼看到真实 Origin 而不是靠猜。
- **「测试连接」必须打需鉴权的端点**：早期用免鉴权的 `/health`，令牌填错也显示「已连接」
  —— 用户会以为配好了，实际所有同步都是 401。现在打 `/selfcheck`，并针对 401 给出
  「令牌长度是 N 位，应该是 64 位」这种可直接照做的提示。
- **按钮反馈就地显示**：早期把结果写进页面底部「诊断」框，而按钮在页面顶部 ——
  点了按钮看不到任何变化，等于没反馈。现在结果卡片紧贴按钮下方。
- **全局入口用 `sidebar.panellist` + 同名 `main` key 配对**，而不是自己造按钮：
  侧栏拥有那个图标按钮并负责把主列切到同名 key，这是槽位目录里写明的机制
  （「每个 list id 对应同名 main 面板」）。早先只注册 `conversation.view`，
  而没有 Session 时页签环不渲染，于是新会话里完全看不到本插件 —— 全局入口必须走侧栏。
- **图标一律用内联 SVG 线性图标，不用 emoji**：emoji 在不同系统/深色模式下渲染不一致
  （Windows 上会变成彩色方块，与 DSH 的图标语言冲突），且无法跟随主题色。
  扩展侧集中在 `src/lib/icons.js`（`self.ELICONS`），面板侧在内联的 `Icon` 组件里，
  两者共用同一套 24×24 路径。
- **面板不依赖宿主的 CSS reset**：`.el-root` 子树内自带 `box-sizing:border-box`。
  之前靠宿主的全局样式，一旦不是 border-box，所有 `height + border` 的组合都会多出几像素
  （预览台量出按键胶囊 21px 而不是 18px）。样式只作用在自己的子树里，绝不写全局选择器。
- **CSS 类名不要跨组件复用**：把统计图表的 `.el-bar` 拿来当进度条，因为它在 CSS 里定义在后，
  直接覆盖掉了进度条的 `height:4px`，在面板里显示成一个 64px 的空盒子。
  现在进度用独立的 `.el-progress`，并有一条断言禁止再出现 `el-bar el-xxx` 这种用法。
