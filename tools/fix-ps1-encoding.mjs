// english-learning — 给带中文的 .ps1 加上 UTF-8 BOM
//
//   node tools/fix-ps1-encoding.mjs [file...]
//
// 为什么需要：Windows PowerShell 5.1 读取**无 BOM** 的 .ps1 时按系统 ANSI 代码页解码，
// 中文会变乱码并连带引发语法错误（引号被吃掉 → MissingEndCurlyBrace）。
// pwsh 7 默认按 UTF-8 读，所以这个问题只在 5.1 / powershell.exe 下暴露 —— 而
// 用户双击运行的很可能是 5.1。加 BOM 后两者都能正确解析。

import { readFileSync, writeFileSync, readdirSync } from 'node:fs'
import { join, dirname, extname } from 'node:path'
import { fileURLToPath } from 'node:url'

const BOM = Buffer.from([0xef, 0xbb, 0xbf])
const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = dirname(HERE)

const args = process.argv.slice(2)
const files = args.length
  ? args
  : (() => {
      const found = []
      const walk = (dir) => {
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
          if (entry.isDirectory()) {
            if (!['node_modules', 'dist', '.git', '.cache'].includes(entry.name)) walk(join(dir, entry.name))
            continue
          }
          if (extname(entry.name).toLowerCase() === '.ps1') found.push(join(dir, entry.name))
        }
      }
      walk(ROOT)
      return found
    })()

let fixed = 0
let already = 0
for (const file of files) {
  const buffer = readFileSync(file)
  if (buffer.subarray(0, 3).equals(BOM)) {
    already++
    console.log('  已带 BOM  ' + file)
    continue
  }
  writeFileSync(file, Buffer.concat([BOM, buffer]))
  fixed++
  console.log('  已加 BOM  ' + file)
}

console.log('')
console.log('处理完成：新增 ' + fixed + ' 个，已有 ' + already + ' 个（共 ' + files.length + ' 个 .ps1）')
