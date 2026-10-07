// english-learning — 生成内置词表种子（CET4/CET6 → 紧凑 JSON）
//
//   node tools/build-glossary.mjs
//
// 输入（缓存于 tools/.cache/，用 tools/fetch-cache.ps1 下载）：
//   cet4.txt     mahavivo/english-wordlists  CET4_edited.txt
//   cet6.txt     同上 CET6_edited.txt
//   ecdict.csv   skywind3000/ECDICT  ecdict.csv（约 354MB，流式扫描，不进内存）
//
// 输出：
//   extension/src/lib/glossary.seed.json   { "meta": {...}, "words": { lemma: [phonetic, translation, tag] } }
//
// ECDICT 的 translation 列里 `\n` 是**字面两字符**的行分隔（见数据格式），转换时替换为 `；`。

import { createReadStream, readFileSync, writeFileSync, existsSync, statSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = dirname(HERE)
const CACHE = join(HERE, '.cache')
const OUT = join(ROOT, 'extension', 'src', 'lib', 'glossary.seed.json')
const FALLBACK = join(ROOT, 'extension', 'src', 'lib', 'glossary.fallback.json')

const LIMIT_CET4 = Number(process.env.GLOSSARY_LIMIT_CET4 || 0) // 0 = 全部
const LIMIT_CET6 = Number(process.env.GLOSSARY_LIMIT_CET6 || 0)

// ── 1. 解析 CET 词表 ──────────────────────────────────────────────────────
/** 行形如：`abandon [əˈbændən] vt.丢弃；放弃，抛弃` */
function parseCET(text, tag) {
  const out = new Map()
  for (const rawLine of String(text).split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue
    if (/^\d+$/.test(line)) continue
    if (/^[A-Z]$/.test(line)) continue
    if (/大纲|单词表|共\s*\d+\s*词/.test(line)) continue
    const m = line.match(/^([a-zA-Z][a-zA-Z'’.\- ]*?)\s*(?:\[([^\]]*)\])?\s+(\S.*)$/)
    if (!m) continue
    const word = m[1].trim().toLowerCase()
    if (word.length < 2 || word.length > 40) continue
    if (/[^a-z'’.\- ]/.test(word)) continue
    const phonetic = (m[2] || '').trim()
    const gloss = m[3].trim()
    if (!gloss) continue
    if (!out.has(word)) out.set(word, { word, phonetic, gloss, tag })
  }
  return out
}

// ── 2. 流式扫描 ECDICT，只留目标词 ────────────────────────────────────────
/** 极简流式 CSV：逐字符状态机，支持引号包裹与 "" 转义（不处理嵌换行的列会漏，实际数据里没有）。 */
async function scanECDICT(file, wanted, onRow) {
  const parser = createInterface({ input: createReadStream(file, { encoding: 'utf8', highWaterMark: 1 << 20 }), crlfDelay: Infinity })
  // 注意：ECDICT 里的 definition 列可能含字面 `\n`（两字符），并非真实换行，所以按行读是安全的。
  let header = null
  let rows = 0
  let hits = 0
  for await (const line of parser) {
    if (!line) continue
    if (header === null) {
      header = splitCSVLine(line)
      continue
    }
    rows++
    const fields = splitCSVLine(line)
    if (fields.length < 5) continue
    const word = (fields[0] || '').trim().toLowerCase()
    if (!wanted.has(word)) continue
    hits++
    onRow(word, { phonetic: fields[1] || '', translation: fields[3] || '', tag: fields[7] || '' })
  }
  return { rows, hits }
}

/** 单行 CSV 切分：支持 "..." 包裹、"" 转义。 */
function splitCSVLine(line) {
  const out = []
  let field = ''
  let inQuotes = false
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]
    if (inQuotes) {
      if (ch === '"') {
        if (line[i + 1] === '"') { field += '"'; i++ } else { inQuotes = false }
      } else field += ch
    } else if (ch === '"') {
      inQuotes = true
    } else if (ch === ',') {
      out.push(field)
      field = ''
    } else field += ch
  }
  out.push(field)
  return out
}

const clean = (s) =>
  String(s || '')
    .replace(/\\n/g, '；')
    .replace(/\r?\n/g, '；')
    .replace(/\s+/g, ' ')
    .replace(/；+/g, '；')
    .trim()

// ── 主流程 ────────────────────────────────────────────────────────────────
async function main() {
  const cet4Path = join(CACHE, 'cet4.txt')
  const cet6Path = join(CACHE, 'cet6.txt')
  const ecdictPath = join(CACHE, 'ecdict.csv')
  for (const p of [cet4Path, cet6Path, ecdictPath]) {
    if (!existsSync(p)) {
      console.error('缺少缓存文件：' + p + '\n请先运行 tools/fetch-cache.ps1（或手动下载到 tools/.cache/）')
      process.exit(2)
    }
  }

  let cet4 = parseCET(readFileSync(cet4Path, 'utf8'), 'CET4')
  let cet6 = parseCET(readFileSync(cet6Path, 'utf8'), 'CET6')
  if (LIMIT_CET4) cet4 = new Map([...cet4].slice(0, LIMIT_CET4))
  if (LIMIT_CET6) cet6 = new Map([...cet6].slice(0, LIMIT_CET6))
  console.log('CET4 解析 ' + cet4.size + ' 词；CET6 解析 ' + cet6.size + ' 词')

  const wanted = new Map()
  for (const [w, row] of cet4) wanted.set(w, row)
  for (const [w, row] of cet6) if (!wanted.has(w)) wanted.set(w, row)
  console.log('待补全 ' + wanted.size + ' 个词条（ECDICT ' + (statSync(ecdictPath).size / 1048576).toFixed(0) + 'MB 流式扫描中…）')

  const enriched = new Map()
  const t0 = Date.now()
  const { rows, hits } = await scanECDICT(ecdictPath, wanted, (word, row) => {
    const translation = clean(row.translation)
    if (!translation) return
    enriched.set(word, { phonetic: clean(row.phonetic), translation, ecdictTag: row.tag })
  })
  console.log('扫描 ' + rows + ' 行，命中 ' + hits + ' 条（' + ((Date.now() - t0) / 1000).toFixed(1) + 's）')

  // ── 3. 合并：ECDICT 提供音标与更规范的释义，CET 的译文作为兜底 ──────────
  const words = {}
  let fromEcdict = 0
  let fromCet = 0
  for (const [word, row] of wanted) {
    const hit = enriched.get(word)
    const translation = hit && hit.translation ? hit.translation : clean(row.gloss)
    if (!translation) continue
    const phonetic = (hit && hit.phonetic) || row.phonetic || ''
    words[word] = [phonetic, translation, row.tag]
    if (hit && hit.translation) fromEcdict++
    else fromCet++
  }

  const payload = {
    meta: {
      schema: 1,
      generatedAt: new Date().toISOString(),
      source: 'CET4/CET6 (mahavivo/english-wordlists) + ECDICT (skywind3000/ECDICT)',
      license: 'ECDICT: MIT；wordlists: 见上游仓库',
      count: Object.keys(words).length,
      fromEcdict,
      fromCet,
      note: 'words[lemma] = [phonetic, translation, tag]，translation 已把 \\n 归一为「；」'
    },
    words
  }

  writeFileSync(OUT, JSON.stringify(payload), 'utf8')
  console.log('写入 ' + OUT + '：' + payload.meta.count + ' 词（ECDICT ' + fromEcdict + ' / CET ' + fromCet + '），' + (statSync(OUT).size / 1048576).toFixed(2) + 'MB')

  // 兜底小词表：体积敏感的场合（如 options 页预览）只加载这一份
  const FALLBACK_WORDS = [
    'abandon', 'ability', 'absorb', 'abstract', 'accurate', 'achieve', 'acknowledge', 'acquire', 'adapt', 'adequate',
    'adjust', 'advocate', 'affect', 'aggregate', 'alleviate', 'allocate', 'ambiguous', 'analyze', 'anticipate', 'apparent',
    'appreciate', 'approach', 'appropriate', 'arbitrary', 'assess', 'assume', 'attribute', 'authentic', 'benefit', 'bias',
    'capable', 'capacity', 'cease', 'coherent', 'coincide', 'collapse', 'commit', 'compensate', 'competent', 'comprehensive',
    'comprise', 'conceive', 'conclude', 'concrete', 'confine', 'conflict', 'consequence', 'considerable', 'consist', 'constitute',
    'constrain', 'consult', 'consume', 'contemporary', 'contradict', 'contribute', 'controversial', 'convention', 'convert', 'convince',
    'crucial', 'cultivate', 'decline', 'deduce', 'deficiency', 'demonstrate', 'denote', 'derive', 'deteriorate', 'devise',
    'diminish', 'discern', 'discrete', 'disperse', 'distinguish', 'distort', 'diverse', 'domestic', 'dominate', 'elaborate',
    'eliminate', 'emerge', 'emphasize', 'empirical', 'enhance', 'enormous', 'ensure', 'entail', 'equivalent', 'essential',
    'establish', 'estimate', 'evaluate', 'evident', 'evolve', 'exaggerate', 'exceed', 'exclude', 'explicit', 'exploit',
    'facilitate', 'feasible', 'fluctuate', 'fundamental', 'generate', 'genuine', 'hypothesis', 'identical', 'illustrate', 'immerse',
    'implement', 'implication', 'impose', 'incentive', 'incidence', 'incline', 'incorporate', 'indicate', 'inevitable', 'infer',
    'inherent', 'initiate', 'innovate', 'insight', 'integrate', 'integrity', 'intense', 'interpret', 'intrinsic', 'justify'
  ].map((w) => w.toLowerCase())
  const fallback = { meta: { schema: 1, count: 0, note: '离线兜底精选词表' }, words: {} }
  for (const w of FALLBACK_WORDS) {
    const row = wanted.get(w)
    const hit = enriched.get(w)
    if (row || hit) {
      fallback.words[w] = [(hit && hit.phonetic) || (row && row.phonetic) || '', (hit && hit.translation) || (row && row.gloss) || '', (row && row.tag) || 'CET']
    }
  }
  fallback.meta.count = Object.keys(fallback.words).length
  writeFileSync(FALLBACK, JSON.stringify(fallback), 'utf8')
  console.log('写入 ' + FALLBACK + '：' + fallback.meta.count + ' 词')
  if (payload.meta.count < 1000) {
    console.error('警告：词表少于 1000 词，请检查数据源是否下载完整')
    process.exit(3)
  }
}

main().catch((e) => {
  console.error('[build-glossary] ' + (e && e.stack ? e.stack : e))
  process.exit(1)
})
