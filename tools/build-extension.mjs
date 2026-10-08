// english-learning — Chrome 扩展构建 / 打包 / 固定扩展 ID 工具
//
// 用法：
//   node tools/build-extension.mjs               # 校验源码 → 生成 extension/dist
//   node tools/build-extension.mjs --zip         # 额外产出 dist/english-learning.zip
//   node tools/build-extension.mjs --crx         # 额外产出 dist/english-learning.crx3 + update.xml
//   node tools/build-extension.mjs --id          # 只打印扩展 ID 与 key，不写 dist
//
// 设计要点：
//   * 扩展 ID 由 manifest.json 的 "key"（SPKI DER 的 base64）派生：sha256 前 16 字节的
//     每个半字节映射到 a-p。密钥对生成一次后复用，因此 ID 永久稳定 —— 这是
//     「策略强制安装」和「令牌配对白名单」都依赖的前提。
//   * 零第三方依赖：只用 node:crypto / node:fs / node:zlib。
//   * 本脚本不做代码打包（扩展源码按 IIFE 命名空间手写，无需 bundler），
//     只做语法校验 + 拷贝 + 可选压缩/签名。

import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } from 'node:crypto'
import { deflateRawSync } from 'node:zlib'
import { mkdirSync, readFileSync, writeFileSync, existsSync, rmSync, readdirSync, statSync, copyFileSync } from 'node:fs'
import { join, dirname, relative, sep, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'

const HERE = dirname(fileURLToPath(import.meta.url))
export const ROOT = dirname(HERE)                       // <仓库路径>（clone 到哪就是哪）
export const EXT_SRC = join(ROOT, 'extension')          // Chrome 加载目录（源码 + dist）
export const DIST = join(EXT_SRC, 'dist')
const KEY_PATH = join(HERE, 'keys', 'extension-key.pem')
const PUB_DER = join(HERE, 'keys', 'extension-key.pub.der')

// ── 扩展 ID 派生 ──────────────────────────────────────────────────────────
/** Chrome 扩展 ID：sha256(SPKI DER) 前 16 字节，半字节映射 a-p。 */
export function extensionIdFromSpki(spkiDer) {
  const digest = createHash('sha256').update(spkiDer).digest('hex').slice(0, 32)
  let id = ''
  for (const nibble of digest) id += String.fromCharCode(97 + parseInt(nibble, 16))
  return id
}

/** 读取（必要时生成）扩展密钥对，返回 { id, keyB64, privateKeyPem, privateKey, publicKey }。 */
export function ensureKeys() {
  let privateKeyPem = null
  if (existsSync(KEY_PATH)) {
    privateKeyPem = readFileSync(KEY_PATH, 'utf8')
  }
  let privateKey = privateKeyPem ? createPrivateKey(privateKeyPem) : null
  if (!privateKey) {
    const pair = generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicExponent: 0x10001,
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      publicKeyEncoding: { type: 'spki', format: 'der' }
    })
    privateKeyPem = pair.privateKey
    mkdirSync(dirname(KEY_PATH), { recursive: true })
    writeFileSync(KEY_PATH, privateKeyPem, 'utf8')
    writeFileSync(PUB_DER, pair.publicKey)
    privateKey = createPrivateKey(privateKeyPem)
  }
  const publicKey = createPublicKey(privateKey)
  const spkiDer = publicKey.export({ type: 'spki', format: 'der' })
  writeFileSync(PUB_DER, spkiDer)
  return {
    id: extensionIdFromSpki(spkiDer),
    keyB64: spkiDer.toString('base64'),
    privateKeyPem,
    privateKey,
    /** KeyObject —— 注意 createPublicKey() 不接受裸 DER Buffer，必须传 { key, format, type }。 */
    publicKey,
    spkiDer
  }
}

// ── 源码校验 ──────────────────────────────────────────────────────────────

/**
 * 本机是否有签名私钥。
 *
 * `tools/keys/*.pem` 是 .gitignore 的（绝不能入库），所以**新 clone 或换一台机器
 * 通常没有它** —— 此时无法构建出带固定扩展 ID 的 dist/zip/crx3。测试套件靠这个
 * 判断来「跳过而不是失败」，见 dsh-plugin/test/smoke.mjs 与 tools/e2e-extension.mjs。
 */
export function hasSigningKey() {
  return existsSync(KEY_PATH)
}

/**
 * 本机能不能复现「已提交的那把扩展」。
 *
 * 构建 dist/zip/crx3 需要与 `extension/manifest.json` 里 `key` 相配的私钥，
 * 而私钥不入库（.gitignore），所以新 clone、换一台机器、或误跑过一次构建
 * （ensureKeys() 会生成一把新密钥）之后，这里都必然不成立。
 *
 * 测试套件用返回的 `ok=false` 去**跳过**构建类断言并说明原因，而不是报成代码回归
 * —— 那条门槛问的是「构建工具还能跑」，不是「这台机器恰好有那把私钥」。
 *
 * @returns {{ok: boolean, reason: string}}
 */
export function committedExtensionBuildable() {
  if (!hasSigningKey()) {
    return { ok: false, reason: '本机没有签名私钥 tools/keys/extension-key.pem（私钥不入库，新 clone / 换机器时正常）' }
  }
  const manifestPath = join(EXT_SRC, 'manifest.json')
  if (!existsSync(manifestPath)) return { ok: false, reason: '缺少 extension/manifest.json' }
  try {
    // 只用读的方式推导公钥：ensureKeys() 会写 .pub.der，检查动作不该有副作用
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    if (!manifest.key) return { ok: false, reason: 'extension/manifest.json 缺少 key' }
    const spkiDer = createPublicKey(createPrivateKey(readFileSync(KEY_PATH, 'utf8'))).export({ type: 'spki', format: 'der' })
    if (manifest.key !== spkiDer.toString('base64')) {
      return { ok: false, reason: 'tools/keys/extension-key.pem 与已提交的 extension/manifest.json key 不匹配（这把私钥是别处生成/后来生成的，用它构建会得到另一个扩展 ID）' }
    }
    return { ok: true, reason: '' }
  } catch (e) {
    return { ok: false, reason: '读取签名密钥失败：' + String((e && e.message) || e) }
  }
}

function walk(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name)
    if (entry.isDirectory()) {
      // dist/node_modules/.git 永不参与；test 只服务于开发，不进扩展产物
      if (['dist', 'node_modules', '.git', 'test'].includes(entry.name)) continue
      walk(p, out)
    } else {
      out.push(p)
    }
  }
  return out
}

/** 校验：manifest 必填键、JS 语法、html 引用的脚本存在、host_permissions 覆盖 DSH。 */
export function validate(sources) {
  const problems = []
  const manifestPath = join(EXT_SRC, 'manifest.json')
  if (!existsSync(manifestPath)) return { problems: ['缺少 extension/manifest.json'], manifest: null }

  let manifest
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  } catch (e) {
    return { problems: ['manifest.json 非法 JSON: ' + e.message], manifest: null }
  }

  for (const k of ['manifest_version', 'name', 'version']) {
    if (manifest[k] === undefined) problems.push('manifest 缺少字段 ' + k)
  }
  if (manifest.manifest_version !== 3) problems.push('manifest_version 必须是 3')

  if (manifest.background?.service_worker) {
    const sw = join(EXT_SRC, manifest.background.service_worker)
    if (!existsSync(sw)) problems.push('service_worker 不存在: ' + manifest.background.service_worker)
  }
  for (const cs of manifest.content_scripts ?? []) {
    for (const js of cs.js ?? []) {
      if (!existsSync(join(EXT_SRC, js))) problems.push('content_scripts 缺失: ' + js)
    }
    for (const css of cs.css ?? []) {
      if (!existsSync(join(EXT_SRC, css))) problems.push('content_scripts css 缺失: ' + css)
    }
  }
  if (manifest.action?.default_popup && !existsSync(join(EXT_SRC, manifest.action.default_popup))) {
    problems.push('default_popup 不存在: ' + manifest.action.default_popup)
  }
  const hp = manifest.host_permissions ?? []
  if (!hp.some((h) => h.startsWith('http://127.0.0.1') || h.startsWith('http://localhost'))) {
    problems.push('host_permissions 需覆盖 http://127.0.0.1:*（否则扩展无法连本地 DSH）')
  }

  // JS 语法：交给 node --check（对 ESM/CJS 都能给出行号级错误）
  const nodeBin = process.execPath
  for (const file of sources) {
    if (!file.endsWith('.js') && !file.endsWith('.mjs')) continue
    try {
      execFileSync(nodeBin, ['--check', file], { stdio: ['ignore', 'ignore', 'pipe'] })
    } catch (e) {
      const detail = (e.stderr ?? Buffer.from('')).toString('utf8').split('\n').slice(0, 6).join(' | ')
      problems.push('语法错误 ' + file + ': ' + detail)
    }
  }

  // importScripts 路径：相对**脚本自身目录**解析。写错的话 service worker 会在启动时
  // 抛 NetworkError 直接死掉，而 content script 照常注入 —— 表现为「能划词但查不到数据」，
  // 极难排查（真踩过）。这里静态校验每个路径都能落到真实文件。
  for (const file of sources) {
    if (!file.endsWith('.js')) continue
    const source = readFileSync(file, 'utf8')
    // 先剥掉注释再匹配，否则注释里提一句 importScripts('src/...') 就会被误判
    const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1')
    const call = code.match(/\bimportScripts\s*\(([\s\S]*?)\)/)
    if (!call) continue
    const literals = [...call[1].matchAll(/['"]([^'"]+)['"]/g)].map((m) => m[1])
    const baseDir = dirname(file)
    for (const spec of literals) {
      if (/^[a-z]+:\/\//i.test(spec)) continue
      const resolved = spec.startsWith('/') ? join(EXT_SRC, spec.slice(1)) : resolve(baseDir, spec)
      if (!existsSync(resolved)) {
        problems.push(
          'importScripts 路径解析不到文件：' + relative(EXT_SRC, file) + " 里的 '" + spec + "'" +
          ' → ' + relative(EXT_SRC, resolved) + '（注意路径相对脚本自身目录，不是扩展根目录）'
        )
      }
    }
  }

  // 扩展页面 ↔ background 的消息契约：页面里 send('xxx') 的每种类型都必须在
  // background.js 的 HANDLERS 里有同名处理器。写漏了只会在运行时报
  // 「未知消息类型: xxx」—— 用户看到一个红色报错，而构建毫无提示（真踩过）。
  {
    const bgPath = join(EXT_SRC, 'src', 'background.js')
    if (existsSync(bgPath)) {
      const bgSource = readFileSync(bgPath, 'utf8')
      const handlerBlock = bgSource.match(/const HANDLERS\s*=\s*\{([\s\S]*?)\n\}/)
      const handlers = new Set()
      if (handlerBlock) {
        for (const m of handlerBlock[1].matchAll(/^\s{2}(?:async\s+)?'([^']+)'\s*\(/gm)) handlers.add(m[1])
        for (const m of handlerBlock[1].matchAll(/^\s{2}(?:async\s+)?([A-Za-z_$][\w$]*)\s*\(/gm)) handlers.add(m[1])
      }
      if (handlers.size === 0) {
        problems.push('无法从 background.js 解析出 HANDLERS 表（消息契约校验会失效）')
      } else {
        for (const file of sources) {
          const rel = relative(EXT_SRC, file).split(sep).join('/')
          if (!rel.endsWith('.js') || rel.startsWith('src/lib/') || rel === 'src/background.js') continue
          const source = readFileSync(file, 'utf8')
          const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1')
          for (const m of code.matchAll(/\bsend\(\s*'([^']+)'/g)) {
            if (!handlers.has(m[1])) {
              problems.push('消息类型没有 background 处理器：' + rel + " 发送 '" + m[1] + "'，但 HANDLERS 里没有它")
            }
          }
        }
      }
    }
  }

  return { problems, manifest }
}

// ── ZIP（store + deflate，手写，零依赖；CRX3 载荷与 --zip 都用它） ─────────
const CRC_TABLE = (() => {
  const t = new Int32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    t[n] = c
  }
  return t
})()

function crc32(buf) {
  let c = 0 ^ -1
  for (let i = 0; i < buf.length; i++) c = (c >>> 8) ^ CRC_TABLE[(c ^ buf[i]) & 0xff]
  return (c ^ -1) >>> 0
}

/** 极简 zip：仅 deflate/store，无 zip64（扩展体积远小于 4GB 上限）。 */
export function makeZip(entries) {
  const chunks = []
  const central = []
  let offset = 0
  const dosTime = (() => {
    const d = new Date()
    return {
      time: ((d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() / 2)) & 0xffff,
      date: (((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate()) & 0xffff
    }
  })()

  for (const { name, data } of entries) {
    const nameBuf = Buffer.from(name.split(sep).join('/'), 'utf8')
    const raw = Buffer.isBuffer(data) ? data : Buffer.from(data)
    const crc = crc32(raw)
    const deflated = deflateRawSync(raw, { level: 9 })
    const useDeflate = deflated.length < raw.length
    const body = useDeflate ? deflated : raw
    const method = useDeflate ? 8 : 0

    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)              // version needed
    local.writeUInt16LE(0x0800, 6)          // UTF-8 flag
    local.writeUInt16LE(method, 8)
    local.writeUInt16LE(dosTime.time, 10)
    local.writeUInt16LE(dosTime.date, 12)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(body.length, 18)
    local.writeUInt32LE(raw.length, 22)
    local.writeUInt16LE(nameBuf.length, 26)
    local.writeUInt16LE(0, 28)
    chunks.push(local, nameBuf, body)

    const cd = Buffer.alloc(46)
    cd.writeUInt32LE(0x02014b50, 0)
    cd.writeUInt16LE(20, 4)                 // version made by
    cd.writeUInt16LE(20, 6)                 // version needed
    cd.writeUInt16LE(0x0800, 8)
    cd.writeUInt16LE(method, 10)
    cd.writeUInt16LE(dosTime.time, 12)
    cd.writeUInt16LE(dosTime.date, 14)
    cd.writeUInt32LE(crc, 16)
    cd.writeUInt32LE(body.length, 20)
    cd.writeUInt32LE(raw.length, 24)
    cd.writeUInt16LE(nameBuf.length, 28)
    cd.writeUInt32LE(0, 42)                 // local header offset placeholder
    cd.writeUInt32LE(offset, 42)
    central.push(cd, nameBuf)

    offset += local.length + nameBuf.length + body.length
  }

  const cdBuf = Buffer.concat(central)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(entries.length, 8)
  end.writeUInt16LE(entries.length, 10)
  end.writeUInt32LE(cdBuf.length, 12)
  end.writeUInt32LE(offset, 16)
  end.writeUInt16LE(0, 20)
  return Buffer.concat([...chunks, cdBuf, end])
}

// ── CRX3（Chrome 扩展包；纯 Node 手写） ──────────────────────────────────
function vint(n) {
  const bytes = []
  let value = n
  do {
    let b = value & 0x7f
    value >>>= 7
    if (value) b |= 0x80
    bytes.push(b)
  } while (value)
  return Buffer.from(bytes)
}

/** protobuf 字段：tag = field<<3 | wireType（2 = length-delimited）。 */
function pbBytes(field, buf) {
  return Buffer.concat([vint((field << 3) | 2), vint(buf.length), buf])
}

/** 扩展 ID（32 字符 a-p）→ crx_id：每个字符还原成一个半字节，共 16 字节。 */
export function crxIdBytes(extensionId) {
  if (!/^[a-p]{32}$/.test(extensionId)) throw new Error('非法扩展 ID: ' + extensionId)
  const out = Buffer.alloc(16)
  for (let i = 0; i < 16; i++) {
    const hi = extensionId.charCodeAt(i * 2) - 97
    const lo = extensionId.charCodeAt(i * 2 + 1) - 97
    out[i] = (hi << 4) | lo
  }
  return out
}

/**
 * 打包 CRX3。
 * 结构：magic 'Cr24' + version(3) + headerLength(LE) + CrxFileHeader(pb) + payload(zip)
 *   CrxFileHeader { AsymmetricKeyProof sha256_with_rsa = 2 { public_key=1, signature=2 }
 *                   bytes signed_header_data = 10000 }
 *   SignedData    { bytes crx_id = 1 }             // = 扩展 ID 的 16 字节
 * 签名输入："CRX3 SignedData\x00" + len(signed_header_data) + signed_header_data + payload
 */
export function makeCrx3(zipBuffer, privateKey, extensionId) {
  const pub = createPublicKey(privateKey).export({ type: 'spki', format: 'der' })
  const idBytes = extensionId ? crxIdBytes(extensionId) : createHash('sha256').update(pub).digest().subarray(0, 16)
  const signedHeaderData = pbBytes(1, idBytes)
  const signingInput = Buffer.concat([
    Buffer.from('CRX3 SignedData\x00', 'utf8'),
    Buffer.from([signedHeaderData.length]),
    signedHeaderData,
    zipBuffer
  ])
  const signature = sign('sha256', signingInput, privateKey)
  const proof = Buffer.concat([pbBytes(1, pub), pbBytes(2, signature)])
  const root = Buffer.concat([
    pbBytes(10000, signedHeaderData),
    pbBytes(2, proof) // sha256_with_rsa
  ])

  const head = Buffer.alloc(12)
  head.write('Cr24', 0, 'ascii')
  head.writeUInt32LE(3, 4)
  head.writeUInt32LE(root.length, 8)
  return Buffer.concat([head, root, zipBuffer])
}

/** 用公钥自校验一个 CRX3：魔数、长度、crx_id、RSA-SHA256 签名。 */
export function verifyCrx3(crx, publicKeyDer) {
  if (crx.subarray(0, 4).toString('ascii') !== 'Cr24') return { ok: false, reason: 'magic 不是 Cr24' }
  if (crx.readUInt32LE(4) !== 3) return { ok: false, reason: '不是 CRX3' }
  const headerLen = crx.readUInt32LE(8)
  const header = crx.subarray(12, 12 + headerLen)
  const payload = crx.subarray(12 + headerLen)

  // 极简 protobuf 读取：只认顶层 field 10000（signed_header_data）与 2（rsa proof）
  let p = 0
  let signedHeaderData = null
  let proof = null
  const readVint = () => {
    let value = 0
    let shift = 0
    while (true) {
      const b = header[p++]
      value |= (b & 0x7f) << shift
      if (!(b & 0x80)) return value >>> 0
      shift += 7
    }
  }
  while (p < header.length) {
    const key = readVint()
    const field = key >>> 3
    const wire = key & 7
    if (wire !== 2) return { ok: false, reason: 'protobuf wireType ' + wire + ' 不支持' }
    const len = readVint()
    const value = header.subarray(p, p + len)
    p += len
    if (field === 10000) signedHeaderData = value
    if (field === 2 && !proof) proof = value
  }
  if (!signedHeaderData || !proof) return { ok: false, reason: '缺少 signed_header_data / rsa proof' }

  let q = 0
  let embeddedPub = null
  let signature = null
  while (q < proof.length) {
    const key = (() => { let v = 0, s = 0; while (true) { const b = proof[q++]; v |= (b & 0x7f) << s; if (!(b & 0x80)) return v >>> 0; s += 7 } })()
    const field = key >>> 3
    const len = (() => { let v = 0, s = 0; while (true) { const b = proof[q++]; v |= (b & 0x7f) << s; if (!(b & 0x80)) return v >>> 0; s += 7 } })()
    const value = proof.subarray(q, q + len)
    q += len
    if (field === 1) embeddedPub = value
    if (field === 2) signature = value
  }
  if (!embeddedPub || !signature) return { ok: false, reason: 'proof 缺少 public_key / signature' }

  const expectedId = extensionIdFromSpki(embeddedPub)
  const claimedId = (() => {
    let body = signedHeaderData
    // SignedData { crx_id = 1 } → tag 0x0a, len, bytes
    if (body[0] !== 0x0a) return null
    const len = body[1]
    return body.subarray(2, 2 + len)
  })()
  if (!claimedId) return { ok: false, reason: 'signed_header_data 不是 SignedData{crx_id}' }
  const idFromClaimed = (() => {
    let s = ''
    for (const byte of claimedId) s += byte.toString(16).padStart(2, '0')
    return s
  })()
  const idFromDerived = [...createHash('sha256').update(embeddedPub).digest('hex').slice(0, 32)].join('')
  if (idFromClaimed !== idFromDerived) return { ok: false, reason: 'crx_id 与公钥不匹配' }

  const signingInput = Buffer.concat([
    Buffer.from('CRX3 SignedData\x00', 'utf8'),
    Buffer.from([signedHeaderData.length]),
    signedHeaderData,
    payload
  ])
  // 注意：createPublicKey() 不接受「已经是公钥的 KeyObject」，
  // 因此这里按类型分支，避免调用方传进来就炸。
  let publicKeyObject
  try {
    if (publicKeyDer && typeof publicKeyDer === 'object' && publicKeyDer.type === 'public') {
      publicKeyObject = publicKeyDer
    } else if (publicKeyDer) {
      publicKeyObject = createPublicKey(publicKeyDer)
    } else {
      publicKeyObject = createPublicKey({ key: embeddedPub, format: 'der', type: 'spki' })
    }
  } catch (e) {
    return { ok: false, reason: '无法构造公钥: ' + String(e.message || e) }
  }
  if (!verify('sha256', signingInput, publicKeyObject, signature)) {
    return { ok: false, reason: 'RSA-SHA256 签名校验失败' }
  }
  return { ok: true, extensionId: expectedId, payloadBytes: payload.length }
}

/** 扩展 zip 内的文件清单（相对 extension/ 的路径，排除 dist 与工具产物）。 */
export function collectDistFiles() {
  const files = walk(EXT_SRC).filter((f) => !f.includes(sep + 'dist' + sep))
  const out = []
  for (const file of files) {
    const rel = relative(EXT_SRC, file)
    if (rel === 'manifest.json' && !existsSync(join(EXT_SRC, 'dist'))) continue
    out.push({ name: rel, data: readFileSync(file) })
  }
  return out
}

/** 生成 dist/。dist 现在是**纯拷贝**：源码目录必须自身可直接加载（扩展作者可能
 *  误加载源码目录 —— 早先的 elsrc 改写造成过「源码与产物行为不一致」，
 *  用户加载源码目录时样式全丢。所以 manifest.key 直接写在源码清单里，
 *  构建只做校验不做改写）。返回 { id, manifest, files }。 */
export function build({ write = true } = {}) {
  const hadSigningKey = hasSigningKey()
  const keys = ensureKeys()
  const manifestPath = join(EXT_SRC, 'manifest.json')
  if (!existsSync(manifestPath)) throw new Error('缺少 extension/manifest.json')
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  // manifest.key 必须与签名密钥一致；不一致说明有人动了 key 或换了密钥 —— 立即报错
  if (!manifest.key) {
    throw new Error('extension/manifest.json 缺少 key —— 扩展 ID 会不稳定。运行 node tools/ext-id.mjs 并把密钥写回清单。')
  }
  if (manifest.key !== keys.keyB64) {
    // 两种成因要分开说：私钥根本不在这台机器上（clone / 换机的常态，
    // 因为 *.pem 是 .gitignore 的），还是密钥文件在但清单 key 被改过。
    if (!hadSigningKey) {
      throw new Error(
        '本机没有签名私钥 tools/keys/extension-key.pem（私钥不入库），' +
        'ensureKeys() 刚生成了一把新密钥，因此与 extension/manifest.json 里已提交的 key 不匹配。\n' +
        '  想构建 dist/zip/crx3：把原来的 extension-key.pem 放回 tools/keys/（换机器时记得带上）。\n' +
        '  确实要换新密钥：node tools/build-extension.mjs --id 会打印新密钥，把 manifest.key 换成它\n' +
        '  （扩展 ID 会变，已装好的扩展与配对令牌都要重来）。'
      )
    }
    throw new Error(
      'extension/manifest.json 的 key 与 tools/keys/extension-key.pem 不匹配。\n' +
      '  若有意更换密钥：删掉 tools/keys/ 下的密钥文件重新生成（扩展 ID 会变，需重新配对/安装）。\n' +
      '  若不是有意：把 key 改回与密钥匹配的值。'
    )
  }

  const sources = walk(EXT_SRC)
  const { problems } = validate(sources)
  if (problems.length) throw new Error('扩展校验失败:\n  - ' + problems.join('\n  - '))

  if (!write) return { id: keys.id, manifest, files: [], keys }

  rmSync(DIST, { recursive: true, force: true })
  mkdirSync(DIST, { recursive: true })
  const files = []
  for (const file of walk(EXT_SRC)) {
    const rel = relative(EXT_SRC, file)
    if (rel.split(sep)[0] === 'dist') continue
    const dest = join(DIST, rel)
    mkdirSync(dirname(dest), { recursive: true })
    copyFileSync(file, dest)
  }

  // 校验 dist：manifest 引用的每个文件都必须存在
  const distFiles = walk(DIST)
  const distSet = new Set(distFiles.map((f) => relative(DIST, f).split(sep).join('/')))
  const missing = []
  if (!distSet.has(manifest.background.service_worker)) missing.push('background: ' + manifest.background.service_worker)
  for (const cs of manifest.content_scripts ?? []) {
    for (const js of cs.js ?? []) if (!distSet.has(js)) missing.push('content_scripts: ' + js)
  }
  if (manifest.action?.default_popup && !distSet.has(manifest.action.default_popup)) missing.push('popup: ' + manifest.action.default_popup)
  if (missing.length) throw new Error('dist 缺失引用文件:\n  - ' + missing.join('\n  - '))

  // 校验 dist 内 HTML 的每个本地引用都存在（dist 是纯拷贝，这里守的是「源码本身没写错」）
  const brokenRefs = []
  for (const file of distFiles) {
    if (!file.endsWith('.html')) continue
    const dir = dirname(relative(DIST, file))
    const html = readFileSync(file, 'utf8')
    for (const m of html.matchAll(/(?:src|href)="(?!https?:|data:|#)([^"]+)"/g)) {
      const ref = m[1].split('?')[0].replace(/^\.\//, '')
      const resolved = [dir, ref].filter((x) => x && x !== '.').join('/')
      if (!distSet.has(resolved)) brokenRefs.push(relative(DIST, file) + ' → ' + m[1])
    }
    if (/elsrc=/.test(html)) brokenRefs.push(relative(DIST, file) + ' → 仍残留未改写的 elsrc')
  }
  if (brokenRefs.length) throw new Error('dist HTML 引用无效:\n  - ' + brokenRefs.join('\n  - '))

  for (const f of walk(DIST)) files.push(relative(DIST, f))
  return { id: keys.id, manifest, files, keys }
}

// ── CLI ───────────────────────────────────────────────────────────────────
const argv = process.argv.slice(2)
const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]
if (isMain) {
  try {
    if (argv.includes('--id')) {
      const keys = ensureKeys()
      console.log('扩展 ID :', keys.id)
      console.log('manifest.key :', keys.keyB64)
    } else {
      const result = build({ write: true })
      console.log('扩展 ID :', result.id)
      console.log('dist    :', DIST, '（' + result.files.length + ' 个文件）')
      for (const f of result.files) console.log('   -', f)

      if (argv.includes('--zip')) {
        const zip = makeZip(collectDistFiles().map((f) => ({ name: f.name, data: f.data })))
        writeFileSync(join(DIST, 'english-learning.zip'), zip)
        console.log('zip     :', join(DIST, 'english-learning.zip'), zip.length + ' bytes')
      }
      if (argv.includes('--crx')) {
        const zip = makeZip(collectDistFiles().map((f) => ({ name: f.name, data: f.data })))
        const crx = makeCrx3(zip, result.keys.privateKey, result.id)
        const check = verifyCrx3(crx, result.keys.publicKey)
        if (!check.ok) throw new Error('CRX3 自校验失败: ' + check.reason)
        if (check.extensionId !== result.id) {
          throw new Error('CRX3 内嵌扩展 ID ' + check.extensionId + ' 与 manifest.key 派生的 ' + result.id + ' 不一致')
        }
        writeFileSync(join(DIST, 'english-learning.crx3'), crx)
        writeFileSync(join(DIST, 'update.xml'), `<?xml version='1.0' encoding='UTF-8'?>
<gupdate xmlns='http://www.google.com/update2/response' protocol='2.0'>
  <app appid='${result.id}'>
    <updatecheck codebase='http://127.0.0.1:19387/english-l/extension/crx' version='${result.manifest.version}' />
  </app>
</gupdate>
`)
        console.log('crx3    :', join(DIST, 'english-learning.crx3'), crx.length + ' bytes', '（自校验通过，ID ' + check.extensionId + '）')
        console.log('update  :', join(DIST, 'update.xml'))
      }
    }
  } catch (e) {
    console.error('[build-extension] ' + e.message)
    process.exit(1)
  }
}
