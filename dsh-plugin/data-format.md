# 共享数据契约（Chrome 扩展 ↔ DSH 宿主插件）

本文件是两端唯一的事实来源。扩展侧实现见 `extension/src/lib/db.js` + `sync.js`，
宿主侧实现见 `dsh-plugin/lib/index.js`。**任何字段变更必须同时改两处 + 本文档。**

## 1. Card（学习卡）

词卡与句卡共用同一结构；`id` 是幂等键，重复收藏同一词 = 更新而非新增。

```jsonc
{
  "id": "w:serendipity",              // 词卡 "w:<lemma小写>"；句卡 "s:<sha1(规范化句子)前16位>"
  "kind": "word",                     // "word" | "sentence"
  "text": "serendipity",              // 原文（词的原形或整句）
  "surface": "serendipities",         // 划取到的原始表面形式（可空）
  "lemma": "serendipity",             // 归一化词形（句卡等于 text）
  "pos": "n.",                        // 主要词性（可空）
  "phonetic": { "us": "ˌserənˈdɪpəti", "uk": "", "audio": { "us": "https://…", "uk": "" } },
  "defs": [ { "pos": "n.", "en": "…", "zh": "…" } ],
  "examples": [ { "en": "…", "zh": "…", "source": "dict|llm|user" } ],
  "translation": "…",                 // 整句中文翻译（kind=sentence 时有值）
  "context": { "sentence": "…", "before": "…", "after": "…", "url": "…", "title": "…", "domain": "…" },
  "tags": ["CET6"],                   // 自由标签
  "source": "selection",              // "selection" | "manual" | "seed" | "dsh"
  "ai": {                             // 由宿主 LLM 补全（阶段6）
    "cloze": "…", "distractors": ["…"], "extraDefs": [], "enrichedAt": "ISO"
  },
  "srs": {
    "state": "new",                   // "new" | "learning" | "review" | "relearning"
    "due": 1770000000000,             // epoch ms（UTC；本地化只发生在展示层）
    "interval": 0,                    // 天（learning 阶段为分钟折算，见 srs.js）
    "ease": 2.5,                      // [1.3, 2.8]
    "reps": 0, "lapses": 0, "step": 0, "streak": 0,
    "lastGrade": null, "lastReviewAt": null
  },
  "createdAt": 1770000000000,         // epoch ms（IndexedDB 才能索引）
  "updatedAt": 1770000000000,         // LWW 合并依据
  "deleted": false,                   // tombstone
  "_rev": 0                           // 宿主写入时 +1，便于诊断
}
```

**不变量**
- `updatedAt` 单调不减；任何字段写入必须先更新它。
- `id` 生成后不可变；lemma 变化 = 新卡。
- 删除 = `deleted:true` + 更新 `updatedAt`，30 天后两端物理清除。

## 2. ReviewEvent（复习事件，只追加）

```jsonc
{ "id": "e:<时间戳36进制>-<随机4位>", "cardId": "w:…", "at": 1770000000000,
  "grade": 2,          // 0=重来 1=困难 2=良好 3=简单
  "mode": "flip",      // "flip" | "listen" | "cloze" | "choice"
  "ms": 4200,          // 从出卡到评分耗时
  "state": "review",   // 评分前状态（统计用）
  "new": false }       // 是否为新卡首次学习（驱动「今日新卡数」）
```

幂等键 `id`：重复上报由宿主忽略。事件不参与 LWW 合并。

## 3. 同步协议

`POST /english-l/sync`，请求头 `X-EL-Token: <token>`、`Content-Type: application/json`。

```jsonc
// 请求
{ "since": 120,                       // 客户端已见的最大 seq；首同步 0
  "push": { "cards": [Card], "events": [ReviewEvent] },
  "client": { "id": "chrome-<扩展ID前8位>", "version": "1.0.0" } }

// 响应 200
{ "seq": 137,                         // 宿主当前最大 seq
  "applied": 3,                       // 被接受的卡数
  "staleIds": ["w:hello"],            // 本次 push 中输给宿主版本的 id（客户端应回滚为宿主版本）
  "changes": [Card],                  // seq > since 的宿主变更（含 tombstone）
  "deleted": ["w:obsolete"],          // changed 中 deleted=true 的 id 汇总
  "eventsAccepted": 5,
  "serverTime": 1770000000000 }
```

**合并规则（明确决策）**
- 卡：`incoming.updatedAt > stored.updatedAt` → 接受；`<` → 记入 `staleIds`；`==` 且内容不同 → 接受宿主版本并记 `staleIds`（宿主权威）。
- 事件：按 `id` 去重后追加。
- 每次成功写入 → `seq += 1`（一个请求内多次写入只 +1，粒度 = 一次同步事务）。
- 客户端拿到响应后：先应用 `changes`，再把 `staleIds` 对应卡回滚为宿主版本，最后把本地 `since = seq`。

## 4. 其他路由

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/english-l/health` | 无鉴权；`{ ok, plugin, version, authRequired, chrome: { path, version, extensionId } }` |
| GET | `/english-l/pair` | 校验令牌；`{ ok, workspaces: [...] }` |
| GET | `/english-l/stats?days=30` | 统计：今日/连续天数/正确率/热力图/薄弱词 |
| POST | `/english-l/lookup` | `{ word, sentence }` → 宿主 LLM 语境释义（503 = LLM 不可用） |
| POST | `/english-l/enrich/start` | `{ ids?: [] }` → `{ jobId }`（AI 补卡批处理） |
| GET | `/english-l/enrich/status?jobId=` | `{ status, done, total, error }` |
| GET | `/english-l/extension/zip` | 扩展 zip 下载（引导用） |
| GET | `/english-l/extension/crx` | CRX3 下载（策略强制安装用） |
| GET | `/english-l/extension/update.xml` | Chrome 自动更新清单 |
| GET | `/english-l/installer.ps1` | 生成策略安装脚本（不自动执行） |
| POST | `/english-l/log` | 扩展错误回传 `{ level, message, detail }` |

## 5. 鉴权

- 令牌：宿主首启生成 `randomBytes(32)` 的 hex，存 `data/config.json`，位数 64。
- 请求头 `X-EL-Token`；宿主用 `timingSafeEqual` 比较（长度不等直接拒）。
- Origin 白名单：**空 Origin**（service worker / curl）、`chrome-extension://*`、宿主自身同源 → 放行；其他 → 403。
- 所有 `/english-l/*` 路由都响应 `OPTIONS` 预检：`access-control-allow-origin: *`、`access-control-allow-headers: content-type, x-el-token`、`access-control-max-age: 600`。
- 令牌失效：宿主返回 401/403 → 扩展界面明确提示重新配对，**不静默丢数据**（放弃 push 前先写入 outbox）。
