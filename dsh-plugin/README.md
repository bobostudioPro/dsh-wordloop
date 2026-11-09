# dsh-wordloop

**划词即发音翻译 · 一键收卡 · SM-2 抽卡复习 · 统计看板** —— Chrome 划词扩展 + DeepSeek Harness 宿主，双向同步。

> 用浏览器划一个词就能听发音、看释义、一键收进卡库；回到 DSH 里用「抽卡」按间隔重复把词记住。
> 卡片、复习记录、统计数据存在本机，扩展与 DSH 之间通过本机回环同步，不经过任何第三方服务器。

[![dsh-plugin](https://img.shields.io/badge/dsh--plugin-✅-green)](#安装)
[![node](https://img.shields.io/badge/node-%3E%3D22-brightgreen)](#安装)

---

## 安装

在 DeepSeek Harness 里，任选一种：

```bash
# ① 设置 → 插件市场 / 添加插件，输入包名
dsh-wordloop

# ② 或命令行加到某个 profile
dsh plugin --profile desktop add dsh-wordloop
```

装好后**重启 DSH**（新增 bundle 不能热加载）。左侧栏会出现「英语学习」图标，
新会话里也能直接点开。

### 配套的 Chrome 扩展

宿主插件里内置了扩展的安装引导（**英语学习 → 设置与安装**）：

1. 复制面板里的**配对令牌**（只用于本机 `127.0.0.1`，不会外发）
2. 在 `chrome://extensions` 打开开发者模式 → 加载已解压的扩展程序 → 选 `extension/dist`
3. 扩展右键 → 选项 → 粘贴令牌 → **保存并测试**

> 扩展源码与构建产物随项目仓库提供；扩展本身**永久免费**（划词、查词、发音、收卡、
> 抽卡复习都可用），即使不装 DSH 宿主也能单机使用。

---

## 功能

| 能力 | 说明 |
| --- | --- |
| 划词取词 | 选中单词或整句即弹卡：音标、美/英发音、中文释义、例句；支持黑名单域名、输入框自动忽略 |
| 一键收卡 | 「＋ 收卡」存进卡库；重复收同一个词是更新而非新增 |
| 抽卡复习 | SM-2 简化版调度（学习步 1 分钟 / 10 分钟 → 毕业 1 天 → 按 ease 增长）；四种模式：翻卡 / 听音 / 完形 / 四选一 |
| 复习交互 | `空格` 看答案、`1`–`4` 评分（按钮直接显示下次间隔预测）、`←`/`→` 翻卡、「撤销评分」真的把 SRS 写回评分前状态 |
| 词汇库 | 搜索 / 筛选 / 改标签 / 删除 / 导出 JSON 与 Markdown / 批量导入 |
| 统计 | 今日与累计、连续天数、正确率、近 N 天复习量柱状图、学习热力图、最需要复练的词 |
| 离线可用 | 内置 5710 条 CET4/CET6 词表，断网也能查词与复习；联网时并行请求词典与宿主模型做增强 |
| 双向同步 | 序号游标 + 逐记录 last-write-wins + 墓碑删除；任一端离线后再连上会自动补齐 |
| 可配置发音 | 「显示卡片时自动发音」开关 + 美音/英音，偏好保存在宿主 `data/settings.json` |

**隐私**：默认只在本机存取。仅当你在选项里显式开启「允许第三方整句翻译兜底」时，整句才会
发往外部翻译服务；卡片文本不会上传到任何服务器。

---

## 环境要求

- DeepSeek Harness（宿主插件）
- Node.js ≥ 22
- Chrome / Edge ≥ 116（MV3）
- 可选：宿主模型可用时启用「AI 补卡」与整句翻译兜底

---

## 数据位置

| 内容 | 路径 |
| --- | --- |
| 卡库、复习记录、同步游标 | `<数据目录>/state.json`、`events.jsonl` |
| 配对令牌与设置 | `<数据目录>/config.json`、`settings.json` |
| 扩展回传日志 | `<数据目录>/extension.log` |
| 被拒访问记录 | `<数据目录>/access.log` |

`<数据目录>` 默认是 `<工作区>/english-learning/data`。插件**不会**假定工作区在哪台机器、
哪个盘：激活时不碰磁盘，第一次真正用到数据时才按下面的顺序挑，逐个试写，第一个能写的胜出：

1. `config.dataRoot`（显式指定，最高优先级，直接就是数据目录）
2. `config.workspace` / 环境变量 `DSH_WORKSPACE`（只指定工作区，数据在 `<工作区>/english-learning/data`）
3. 实时会话的工作区（`agent.session.header.cwd`）
4. 宿主工作区兜底根（`sandboxPolicy.workspaceRoot`，默认宿主进程的 cwd）
5. 已登记的 workspace 项目路径 / 宿主进程 cwd
6. 兜底：`$DSH_HOME/wordloop/english-learning/data` —— 保证任何机器都能激活

第 4～6 项只是**暂定**：只要目录里还没有卡库，一旦出现真实会话工作区就会改绑过去
（配对令牌与用户偏好会一起带过去，不需要重新配对）；已经写过卡库则永不搬迁，
避免把卡库拆成两份。当前实际用的目录与来源见面板「数据与维护」，或
`GET /english-l/health` 的 `storage` 字段（`dir` / `source` / `candidates`）。

数据都在你自己的磁盘上；换机时把整个 `<数据目录>` 复制过去即可。

覆盖方式（写 `<profile>/cordis.patch.yml`）：

```yaml
- id: dsh-wordloop
  name: dsh-wordloop
  config:
    dataRoot: D:\my-wordloop-data   # 或 workspace: D:\my-workspace
```

---

## 许可与付费

本软件采用**专有许可**（见 [LICENSE](./LICENSE)）：免费功能可永久免费用于个人学习，
付费功能（Pro / Cloud）需要许可证密钥。

- 免费：划词取词、发音、本地词表查词、收卡、抽卡复习、本地统计、单机使用
- Pro：AI 补卡、导出增强、高级统计与弱项推荐等
- Cloud：托管模型调用、多设备同步与云备份

未经许可**不得再发布或转售**本软件。许可证校验在宿主插件内完成，扩展在没有宿主时
自动降级为免费功能。

---

## 相关链接

- 源码仓库：<https://github.com/bobostudioPro/dsh-wordloop>
- 问题反馈 / 需求：<https://github.com/bobostudioPro/dsh-wordloop/issues>
- DSH 插件生态：给仓库打 `dsh-plugin` GitHub topic 即可被发现
