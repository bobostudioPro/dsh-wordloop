// 守卫：阻止在**工作区根目录**误发布
//
// 真实事故：根 package.json 的 private 被改成 false 后，在仓库根执行 `npm publish`
// 会把整个仓库当成一个叫 `dsh-wordloop-workspace` 的包推上去（连带 docs/、tools/、
// dsh-plugin/ 全部源码），而 npm 的报错只会说「这个包不存在」——完全看不出是「目录错了」。
//
// 这里把那个晦涩的 403 换成一句能照做的提示。挂在根 package.json 的 prepublishOnly 上。

const lines = [
  '',
  '✗ 这里是工作区根目录，不是要发布的 npm 包。',
  '',
  '  要发布的是子目录里的插件包：',
  '    dsh-plugin/package.json  →  dsh-wordloop',
  '',
  '  正确做法（会先跑包自检 + 七套回归，再发布）：',
  '    node tools/publish-plugin.mjs             直接发布',
  '    node tools/publish-plugin.mjs --stage     走 staged 发布（stage-only 令牌用这个）',
  '',
  '  在这里直接 npm publish 会把整个仓库（含 docs/、tools/、扩展源码）当成一个名为',
  '  dsh-wordloop-workspace 的包装上去 —— 那不是你要发的东西。',
  ''
]
console.error(lines.join('\n'))
process.exit(1)
