// 语法/括号诊断：用 Node 真实解析器（vm.Script）而不是字符串启发式。
// 字符串扫描在「模板字符串里嵌正则」时必然误判 —— 这个工具就是为了不再踩那个坑。
//
// 用法：
//   node tools/syntax-check.mjs <file...>          # 逐个文件检查
//   node tools/syntax-check.mjs --dir <dir>        # 递归检查目录下所有 .js/.mjs
//
// 退出码：0 = 全部通过；1 = 有文件不通过。

import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, extname, relative, dirname } from 'node:path'
import vm from 'node:vm'

const args = process.argv.slice(2)
let files = []

if (args[0] === '--dir') {
  const root = args[1]
  const skip = new Set(['node_modules', 'dist', '.git', '.cache'])
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (!skip.has(entry.name)) walk(join(dir, entry.name))
        continue
      }
      if (['.js', '.mjs', '.cjs'].includes(extname(entry.name))) files.push(join(dir, entry.name))
    }
  }
  walk(root)
  console.log('检查目录 ' + root + '（' + files.length + ' 个文件）\n')
} else {
  files = args
}

if (!files.length) {
  console.error('用法: node tools/syntax-check.mjs <file...> | --dir <dir>')
  process.exit(2)
}

let failed = 0
for (const file of files) {
  const source = readFileSync(file, 'utf8')
  const isModule = /^\s*(import|export)\s/m.test(source.slice(0, 4000))
  try {
    if (isModule) {
      // 模块语法：用动态 import 的解析阶段（不执行）无法做到，这里用 vm.SourceTextModule 若可用
      if (typeof vm.SourceTextModule === 'function') {
        // 只解析不链接
        new vm.SourceTextModule(source, { identifier: file })
      } else {
        new vm.Script(source, { filename: file }) // 降级：ESM 关键字会报错，故先探测
      }
    } else {
      new vm.Script(source, { filename: file })
    }
    console.log('  OK   ' + (args[0] === '--dir' ? relative(args[1], file) : file))
  } catch (e) {
    failed++
    const where = e.stack && /:(\d+)\n/.exec(e.stack)
    console.log('  FAIL ' + (args[0] === '--dir' ? relative(args[1], file) : file))
    console.log('       ' + String(e.message).split('\n')[0])
    if (where) console.log('       行号约 ' + where[1])
  }
}

console.log('')
console.log(failed ? failed + ' 个文件不通过' : '全部通过 ✓')
process.exit(failed ? 1 : 0)
