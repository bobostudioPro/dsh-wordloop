// english-learning — 从 dist/manifest.json 派生 Chrome 扩展 ID
//
//   node tools/ext-id.mjs [manifest.json 路径]
//
// 输出：32 个 a-p 字符的扩展 ID（Chrome 的 ID 定义：sha256(SPKI DER) 前 16 字节，
// 每个半字节映射到 a-p）。
//
// 为什么单独做成脚本：Windows PowerShell 5.1 读无 BOM 的 UTF-8 JSON 会按 ANSI 解码，
// 中文扩展名里的引号会被吃掉，ConvertFrom-Json 直接报错。所以 PS 侧只负责调用这里。

import { readFileSync, existsSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const manifestPath = resolve(process.argv[2] || join(HERE, '..', 'extension', 'dist', 'manifest.json'))

if (!existsSync(manifestPath)) {
  console.error('找不到 manifest：' + manifestPath)
  process.exit(2)
}

let manifest
try {
  manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
} catch (e) {
  console.error('manifest 不是合法 JSON：' + String(e.message || e))
  process.exit(3)
}

if (!manifest.key) {
  console.error('manifest 里没有 key（未构建过，或构建时密钥生成失败）')
  process.exit(4)
}

const spki = Buffer.from(String(manifest.key), 'base64')
const digest = createHash('sha256').update(spki).digest('hex').slice(0, 32)
const id = [...digest].map((c) => String.fromCharCode(97 + parseInt(c, 16))).join('')

// 只输出 ID 本身，方便 PowerShell 直接接管道取值
process.stdout.write(id + '\n')
