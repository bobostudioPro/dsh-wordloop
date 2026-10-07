# 发布与收费设计方案

> 面向 `english-learning`（Chrome 划词扩展 + DSH 宿主插件，56 个文件 / 约 1.2 万行）。
> 本文所有生态结论都来自**实测**（npm registry / 真实 catalog / 官方文档），不是推测；
> 引用的原始来源在每节末尾列出。

---

## 0. 一页结论

| 问题 | 结论 |
| --- | --- |
| 怎么发布？ | 打成 **npm 包**（`dsh.bundle.patch` + `dsh.client`），装到 DSH 里叫「bundle」；用户在**设置 → 插件市场**或「添加插件」里输入包名 / GitHub 地址 / 本地目录即可安装 |
| 怎么被发现？ | ① GitHub 仓库打 **`dsh-plugin` topic**（宿主 CONTRIBUTING 指定的官方发现方式）② 提交到社区目录（dsh-plugin.org / dsh-plugin-shop / dsh.market …）③ npm `keywords` |
| 目录能帮我收钱吗？ | **不能。** 实测 13,950 条 catalog 记录，字段只有 name/version/integrity/repository/license/tier/publishedAt/installSize/dshPeers… **没有任何价格或交易字段**。收费必须自建 |
| Chrome 扩展能收钱吗？ | **不能走商店内置支付** —— Chrome Web Store 的支付系统 2020 起弃用、2021 关停。付费要么自建许可证，要么用第三方结算（Paddle/Lemon Squeezy/Dodo 等） |
| 那钱从哪来？ | 三层：**Free**（划词/查词/抽卡，永远免费，用来上目录和获客）→ **Pro 买断**（本地能做的增强）→ **Cloud 订阅**（我的服务器承担成本的项）。详见 §3 |
| 收费闸门放哪？ | **全部放在宿主插件（闭源）**，扩展保持开源免费；扩展没有宿主时自动降级为 Free。这样既绕开商店支付限制，又让破解成本最高 |
| 能防住破解吗？ | **不能。** JS 生态没有强 DRM。客户端校验只挡「顺手破解」。真正收得到钱的是「我承担成本的服务」和「持续更新」——见 §3.5 的诚实边界 |

---

## 1. 事实基线（实测）

### 1.1 安装机制：DSH 的「bundle」就是一个 npm 包

你这台机器上 `plugin_manager.list_bundles` 的真实输出里，第三方插件和你自己的插件是**同一种东西**：

```
{ "name": "dsh-plugin-whale-pet", "version": "0.2.9", "installed": true, "removable": true,
  "rows": [{ "rowId": "whale-pet", "moduleName": "dsh-plugin-whale-pet", "entryId": "include:whale-pet" }] }
{ "name": "english-learning",     "version": "1.0.0", "installed": true, "removable": true,
  "rows": [{ "rowId": "english-learning", "moduleName": "english-learning", "entryId": "include:english-learning" }] }
```

**已发布的第三方插件的真实 `package.json`**（从 npm registry 拉取 `dsh-plugin-whale-pet@0.2.9`）：

```json
{
  "name": "dsh-plugin-whale-pet",
  "version": "0.2.9",
  "license": "SEE LICENSE IN LICENSE",          // ← 闭源商业插件的惯例写法
  "main": "lib/index.js",
  "engines": { "node": ">=22" },
  "dsh": {
    "bundle": { "patch": "./cordis.patch.yml" },  // 宿主侧：patch 层
    "client": { "inject": ["@deepseek-ai/dsh-client-locale", "..."], "platform": "web" }  // 客户端侧
  },
  "repository": { "type": "git", "url": "git+https://github.com/Yifffan/dsh-plugin-whale-pet.git" }
}
```

注意它**没有** `peerDependencies`。但插件管理器会因「不兼容的 DSH peer 依赖」拒绝安装，说明部分插件是用 `peerDependencies` 声明兼容窗口的（§2.4）。

### 1.2 发现机制（官方）

宿主自己的 `CONTRIBUTING.md` 写明：**给仓库打 `dsh-plugin` GitHub topic** 就是插件发现方式。
社区目录都围绕这个 topic 抓取。

### 1.3 社区目录的真实数据结构（决定「能不能挂价格」）

拉取 `dsh-plugin-shop` 的正式 catalog（`schemaVersion: 5`，**13,950** 条）：

```json
{
  "name": "@1lyn-en/dsh-whale",
  "version": "3bfc3a92ab79938da2d8d1e5936b3bc3cf9a7349",
  "integrity": "3bfc3a92…",
  "publishedAt": "2026-09-20T09:17:53Z",
  "repository": "https://github.com/1Lyn-en/dsh-whale",
  "license": "MIT",
  "catalog": { "category": "tool", "summary": { "en": "…" } },
  "source": "github", "repo": "1Lyn-en/dsh-whale", "added": "2026-08-31",
  "installSize": 4123936,
  "tier": "community"
}
```

全部出现过的字段：`added, catalog, compatibility, dshPeers, installSize, integrity, license, metadata,
name, peers, publishedAt, publisher, repo, repository, source, subdir, tarball, tier, unpackedSize, version`

**没有 price / paid / purchase / fee 之类的任何字段。** `tier` 只是 `community`（对应官方的 `official`）。
→ **目录是分发与发现渠道，不是交易渠道。**

### 1.4 生态规模与商业化现实

第三方作者用实测数据公开过：两个关键词取交集 8,620 命中、772 候选，逐个核对 `dsh` 字段后
**只有 324 个真插件**；且下载量高度集中（同一能力的第一名与追赶者能差 14×–43×），该作者因此
**退役 3 个、冻结 7 个**插件，理由是「维护成本 vs 真实使用」。

对你的含义：**免费层必须足够好，因为这是唯一的上目录与获客方式；纯本地工具型功能很难直接收费。**

### 1.5 Chrome 扩展的支付限制

Chrome Web Store 内置支付**已弃用**：2020-09 宣布、2021 起停止。现在商店里的付费扩展都是
自建许可证 + 第三方结算（Paddle / Lemon Squeezy / Dodo / Stripe 等）。

原始来源：

- npm registry 的 whale-pet 清单：<https://registry.npmjs.org/dsh-plugin-whale-pet>
- dsh-plugin-shop catalog：<https://LivXue.github.io/dsh-plugin-shop/v1/index.json>
- DSH Plugin Hub（社区市场，含提交入口）：<https://dsh-plugin.org>
- 插件开发知识库 / 发布工程：<https://github.com/PerryLink/dsh-plugin-guide>
- 生态实测与退役判据：`guide/when-to-retire-a-plugin.md`（同仓库）
- Chrome 商店支付弃用公告：<https://developer.chrome.com/docs/webstore/cws-payments-deprecation>

---

## 2. 发布设计

### 2.1 命名与仓库

| 项 | 建议 | 理由 |
| --- | --- | --- |
| npm 包名 | `dsh-plugin-english-learning`（或 scoped `@你的名字/dsh-plugin-english-learning`） | 社区惯例是 `dsh-plugin-*`；scoped 也可以但要保持仓库同名 |
| GitHub 仓库 | 与包名完全一致 | 目录会做 name↔repo 对齐；改名会让已收录条目失联 |
| topic | `dsh-plugin`（必打） | 官方发现机制 |
| npm keywords | `deepseek, deepseek-harness, dsh, dsh-plugin, english, vocabulary, srs, flashcard, dictionary` | npm 搜索与目录分类 |

> ⚠️ 当前你的包名是 `english-learning` 且 `private: true`。发布前必须改名（或接受这个名字），
> 否则目录收录不了、`npm publish` 会被 private 拦住。

### 2.2 需要改的清单（本仓库当前差距）

```
[ ] dsh-plugin/package.json
    - name            → dsh-plugin-english-learning
    - private: true   → 删除（要发布就不能 private）
    - license         → 视商业模式：闭源用 "SEE LICENSE IN LICENSE"，开源用 MIT
    - repository      → { type: git, url: git+https://github.com/<你>/dsh-plugin-english-learning.git }
    - keywords        → 见 2.1
    - engines         → { "node": ">=22" }
    - peerDependencies→ 见 2.4（声明 DSH 兼容窗口，别写死）
    - files           → 检查是否已包含 lib/ client/ cordis.patch.yml README.md LICENSE
[ ] 根目录加 LICENSE（闭源用专有许可文本；开源用 MIT）
[ ] 根目录加 package.json（工作区脚本：build/test/publish）
[ ] 加 .gitignore（node_modules、data/、extension/dist、tools/keys/*.pem、*.crx3、.e2e-shots）
[ ] git init + 首次提交（当前还不是 git 仓库）
[ ] .github/workflows/release.yml（tag → 测试 → npm publish --provenance → GitHub Release）
[ ] CHANGELOG.md（与 GitHub Release 同一来源，别手写两份）
[ ] README 顶部加目录徽章（dsh-plugin.org 的 listed.svg / dsh-plugin-doctor 校验徽章）
```

### 2.3 三个发布面

| 面 | 产物 | 渠道 | 收费？ |
| --- | --- | --- | --- |
| **DSH 宿主插件** | npm 包 | npm + DSH「添加插件」/ 社区目录 | **收费闸门放这里** |
| **Chrome 扩展** | `extension/dist` → zip / crx3 | Chrome Web Store（免费）+ 自签名 CRX3 自托管更新（需策略或开发者模式） | 免费（绕开商店支付限制） |
| **文档/落地页** | README + 一个静态页 | GitHub Pages（可同时托管 `update.xml` 与许可证说明） | — |

扩展的 `crx3` 与 `update.xml` 你已经能构建（`tools/build-extension.mjs --zip --crx`）。
自托管自动更新在 Chrome 137+ 上需要企业策略；**普通用户走 Web Store 安装**才是正路
（你已经有 `key` 固化了扩展 ID，上架后 ID 不会变，这是对的）。

### 2.4 发布流水线（照发布工程规范）

```yaml
# .github/workflows/release.yml（要点）
on:
  push:
    tags: ['v*']
permissions:
  contents: write     # 建 GitHub Release 需要
jobs:
  release:
    steps:
      - uses: actions/checkout@v4
      - run: pnpm install --frozen-lockfile
      - run: pnpm test                    # 你的 7 套回归，全绿才继续
      - run: npm publish --provenance --access public
      - run: gh release create "$TAG" --generate-notes   # 幂等：已存在就跳过
```

三条硬约束（来自发布工程文档，都是踩过的坑）：

1. **tag 推送触发**，不要手动 `npm publish` —— 手动发布正是 release notes 与 CHANGELOG 漂移的根源。
2. **`--provenance`**：一个参数换来签名的供应链证明，是给审核者最便宜的信任信号。
3. **tag 不能重发**：发错了就修 commit、强移 tag、重跑，并接受第一次已作废。

**`peerDependencies` 要同时容纳 stable 与 rc 窗口**（开发预览期 DSH 会并发多条线，
例如 `0.1.2-rc.1` / `0.1.5-alpha.1` / …）。写死窄范围会让用户升级 DSH 后装不上你的插件
—— 这是第三方插件最常见的「装不上」投诉来源。

### 2.5 上架动作清单

```
[ ] npm publish（首次用 --access public；scoped 包必须显式 public）
[ ] GitHub 仓库打 topic: dsh-plugin
[ ] 提交到 DSH Plugin Hub：https://dsh-plugin.org/zh/submit
[ ] （可选）PR 到 dsh-plugin-shop / dsh.market / dshfind 的收录（多为按 topic 自动抓取）
[ ] （可选）跑一遍 dsh-plugin-doctor 拿校验徽章放进 README
[ ] Chrome Web Store 开发者账号（一次性 $5）+ 提交扩展 zip（免费）
[ ] README 写清：免费层是什么、Pro 是什么、怎么买、许可证怎么激活
```

---

## 3. 收费设计

### 3.1 三层产品

| 层 | 内容 | 为什么这样分 | 建议定价 |
| --- | --- | --- | --- |
| **Free** | 划词取词、美/英发音、本地 5710 词表查词、收卡、SM-2 抽卡复习（四模式）、本地统计、无宿主单机可用 | **必须白送**：这是上目录、被推荐的唯一理由；也是绕过商店支付限制后唯一的获客入口 | 0 |
| **Pro（买断，含 1 年更新）** | AI 补卡（释义/例句/完形/干扰项）、Anki / CSV / Markdown 导出、高级统计（遗忘曲线、弱项推荐、复习预测）、批量清洗与去重、多设备**手动**合并导入导出、优先答疑 | 这些是「本地能算出来」的增强：价值实、成本低、无需我的服务器。买断符合个人开发者的现金流与用户对工具的心理预期（工具类订阅抵触大） | **¥49–99** |
| **Cloud（订阅）** | 托管 AI（不用自己配模型，用我的 key）、多设备实时同步与云端备份、跨设备连续天数、网页版复习 | 只有这类才**天然适合订阅**：我承担 API 与带宽成本，用户也理解「按量付费」 | **¥9–19 / 月** 或 ¥99–199 / 年 |

> 关键判断：**DSH 插件的 AI 能力默认走用户自己的模型额度**（你的插件是 `ctx.llm`），
> 所以「AI 补卡」本身对我零成本 → 它适合放 Pro 买断；而「托管 AI」才需要我的 key → 放订阅。
> 不要把它们混在一层，否则要么你替用户付模型钱，要么用户觉得订阅不值。

### 3.2 什么能收费、什么不能

**能收（按可辩护程度排序）**

1. **我承担边际成本的东西**：托管 AI 调用、云同步存储、云端备份 —— 收钱天经地义。
2. **我的持续劳动**：导出格式、统计模型、词库维护与更新 —— 属于「诚实用户闸门」，可被破解但值得收。
3. **凭证与服务**：许可证、优先支持、版本更新通道。

**不能收（收了一定被骂 / 收不到）**

- 划词查词本身（生态里免费替代品极多，且 DSH 用户普遍会自己动手）。
- 本地已有的 SM-2 抽卡（这是「标准功能」，不是卖点）。
- 用**用户自己的**模型额度却按次收费。
- 把已有免费功能「搬」到付费墙后面（老用户会立刻出走，目录评论区会反噬）。

### 3.3 许可证技术架构

```
                 ┌──────────────────────────────┐
   作者侧         │ tools/make-license.mjs       │  私钥（绝不进仓库）
                │  签发 Ed25519 许可证          │  ← 环境变量 / 密钥库
                └──────────────┬───────────────┘
                               │ 许可证字符串（base64）
   用户侧（DSH 宿主，闭源）      ▼
                ┌──────────────────────────────┐
                │ lib/license.js               │
                │  ① 内嵌公钥验签               │
                │  ② 校验 exp / plan / features │
                │  ③ 设备指纹绑定 + 宽限          │
                │  ④ 可选：在线激活/撤销          │
                └──────────────┬───────────────┘
                               │ entitlement
                 ┌─────────────┴──────────────┐
                 ▼                            ▼
   /english-l/license（面板读状态）    Pro 路由守卫 requireFeature('ai-enrich')
                 │
                 ▼
   扩展（开源/免费）：问宿主「是否 Pro」；宿主不可达 → 按 Free 降级
```

**许可证格式（建议）**

```
EL1.<base64url(payload)>.<base64url(ed25519_signature(payload))>

payload = {
  v: 1,
  licenseId: "EL-2026-0001",
  plan: "pro" | "cloud",
  features: ["ai-enrich", "export-anki", "stats-advanced"],   // 显式能力列表，便于以后分层
  issuedAt: 1790000000000,
  expiresAt: 1820000000000,        // null = 永久（买断）；订阅到期前 14 天开始提醒
  updatesUntil: 1820000000000,     // 买断的「含 1 年更新」语义
  deviceLimit: 3,
  sub: "buyer@example.com"          // 可选，用于售后
}
```

**实现要点**

- **离线可验**：公钥内嵌在插件里，纯 `node:crypto` 的 `verify(null, payload, publicKey, sig)`；断网可用（这是必须的，你的用户在内网/离线场景也用）。
- **校验位置**：宿主插件。客户端 `client.js` 只读 `/english-l/license` 的状态用于显示 —— 因为 `client.js` 是明文可读的，把它当闸门等于没有闸门。
- **设备指纹**：`sha256(hostname + platform + 主网卡 MAC + 安装 salt)` 截断；`deviceLimit` 超限则提示解绑。
- **在线激活（建议做，但非必须）**：Cloudflare Worker + KV/D1，存 `licenseId → { devices[], revoked, plan }`。
  - 断网宽限：无法联网时按上次成功校验的结果放行 7 天。
  - 撤销：退款/泄漏时拉黑；用户下次联网激活即失效。
- **优雅降级**：无许可证 = 隐藏 Pro 入口并给出「了解 Pro」按钮，**绝不阻断**核心功能，也不弹侵扰式弹窗。目录审核和口碑都吃这一套。
- **路径**：`data/license.key`（与 `config.json` 同级），面板设置页给「激活 / 查看状态 / 解绑本机」三件事。

### 3.4 支付与发码闭环

| 通道 | 适合 | 备注 |
| --- | --- | --- |
| **面包多 / 爱发电** | 国内起步、买断或订阅 | 面包多支持自动发货 + webhook，最省事 |
| **Lemon Squeezy / Paddle / Dodo** | 国际 + 需要它帮你处理税务 | 抽成较高但省心；[Dodo 有扩展商业化指南](https://dodopayments.com/zh/blogs/monetize-chrome-extension) |
| **微信 / 支付宝个人收款** | 极小规模、纯手动 | 只适合前 50 单，务必手工发码并对账 |
| **Stripe** | 有主体后 | 国内个人不便 |

**自动发码闭环**：支付成功 → webhook → 我的 Worker 验签 → 生成许可证 → 邮件/页面展示
「许可证字符串 + 激活三步说明」。**不要做「下载即激活」**，用户换机、重装都会来找你。

### 3.5 反破解的诚实边界

必须承认：**插件是本地 JS，任何人都能改。** 我能做到的与做不到的：

| 能做 | 不能做 |
| --- | --- |
| 让「顺手改一行就白嫖」变得麻烦（验签 + 能力列表 + 服务端下发） | 阻止有能力的用户完全绕过客户端校验 |
| 把**高价值、需成本**的能力放服务端（托管 AI、云同步），按 license 计费 | 用客户端开关保护纯本地功能 |
| 用 `--provenance` + 校验徽章建立「我是正规来源」的信任 | 用 DRM 阻止代码被读取 |
| 用持续更新（新词库、新导出格式、新统计）维持付费意愿 | 靠一次性买断吃一辈子 |

**结论**：把「能收费的东西」尽量设计成**服务端参与**的形态；本地增强作为 Pro 的附加价值，
而不是唯一卖点。这样即使被破解，你的成本也没被白嫖。

### 3.6 合规与文案

- 卖软件要写清**服务范围、更新期限、退款政策、隐私政策**（你的插件读用户划词内容，
  国内要说明数据不出本机；如用托管 AI 则要说明会发送到服务器）。
- 起步阶段用「赞助 / 支持开发，回馈 Pro 许可证」可规避部分资质问题；有规模后再考虑主体与发票。
- **扩展上架商店时不要写「付费解锁」**（商店没有支付）；把 Pro 说明放在 README 与插件面板。

---

## 4. 实施路线

| 阶段 | 目标 | 具体改动 | 验收 |
| --- | --- | --- | --- |
| **P0 可发布**（半天） | 能被别人装上 | 改包名/去 private/加 repository+keywords+engines/peerDeps；根目录加 LICENSE、.gitignore、package.json；`git init`；README 加安装段与徽章 | `npm pack` 产物在干净 profile 里能 `dsh plugin add` 装上并跑通七套回归 |
| **P1 上目录**（半天） | 被搜到 | GitHub 打 `dsh-plugin` topic；提交 dsh-plugin.org；release.yml（tag→测试→`npm publish --provenance`→Release）；CHANGELOG | 从 npm 装到全新机器成功；Release 与 CHANGELOG 一致 |
| **P2 许可证骨架**（1–2 天） | 能卖买断版 | 新增 `lib/license.js`（验签+entitlement+设备指纹）、`/license` 路由、`tools/make-license.mjs`、面板「许可证」卡片、Pro 能力守卫；单测：伪造/过期/篡改/超设备/断网宽限 | 伪造许可证必须被拒；无许可证时功能降级且核心可用（新增 1 套测试） |
| **P3 云能力**（按需） | 订阅有东西可卖 | Worker 激活服务（KV）+ 托管 AI 路由 + 云同步；订阅到期提醒 | 断网 7 天内可用；撤销后联网即失效 |

**回归要新增的测试**（P2 起）：许可证验签矩阵、降级行为、`/license` 契约、激活/解绑流程。
现有 7 套测试（含面板预览台）保持全绿是发布闸门。

---

## 5. 待你决策

1. **商业模式**：只做买断（简单、现金流好）／买断 + 订阅双轨（推荐，但要做云服务）／纯赞助？
2. **开源范围**：插件闭源 + 扩展开源（推荐，闸门在宿主）／全开源只卖服务／全闭源？
3. **定价**：Pro 买断 ¥49 / ¥69 / ¥99？Cloud 订阅 ¥9 / ¥15 / 月？
4. **收款通道**：面包多 / 爱发电 / Paddle / 先手动收款？
5. **要不要做在线激活服务**（多花 1 天，换来撤销与多设备能力）？
6. **扩展是否上 Chrome Web Store**（$5 开发者账号 + 审核；不上架则用户要开开发者模式）？

定了这 6 条，P0→P2 我可以直接实现并跑回归。
