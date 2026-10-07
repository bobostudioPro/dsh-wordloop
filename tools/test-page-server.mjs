// english-learning — E2E 用的静态测试页服务器
//
//   node tools/test-page-server.mjs [port]
//
// 提供一个用于验证划词功能的最小页面：普通段落、超长段落、输入框、
// 以及一个 iframe（验证 all_frames 行为）。端口默认 0 = 随机，启动后打印实际端口。

import http from 'node:http'

// 注意：测试用词必须真的在内置 CET4/CET6 词表里，否则浮层会走到「本地词表没有这个词」
// 分支，断言就测不出正常路径了（resilient / ubiquitous / candid / flaky 都不在 CET4/CET6 里，
// 这一点是实测确认的，不要再换回去）。
export const TEST_PAGE = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>english-learning E2E 测试页</title>
  <style>
    body { font-family: Georgia, serif; font-size: 20px; line-height: 1.9; margin: 40px auto; max-width: 720px; color: #111; }
    h1 { font-size: 26px; }
    #long { font-size: 17px; color: #333; }
    input { font-size: 18px; padding: 8px; width: 100%; }
    iframe { width: 100%; height: 90px; border: 1px solid #ccc; }
  </style>
</head>
<body>
  <h1>Selection test fixture</h1>
  <p id="short">The subtle engineer finally fixed the test.</p>
  <p id="long">The relevant question is whether a reluctant engineer would deprecate this behaviour after the inevitable delay. An accurate assessment requires considerable patience and a reliable schedule.</p>
  <p>Type here (selection must NOT trigger): <input id="input" value="subtle input should stay quiet" /></p>
  <iframe id="frame" src="/iframe"></iframe>
</body>
</html>`

export const IFRAME_PAGE = `<!DOCTYPE html>
<html><body style="font-family:Georgia,serif;font-size:20px">
  <p id="inner">Inside the frame: a reluctant engineer appears here.</p>
</body></html>`

export function startPageServer(port = 0) {
  const server = http.createServer((request, response) => {
    const url = new URL(request.url || '/', 'http://localhost')
    if (url.pathname === '/iframe') {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      response.end(IFRAME_PAGE)
      return
    }
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
    response.end(TEST_PAGE)
  })
  return new Promise((resolve) => {
    server.listen(port, '127.0.0.1', () => {
      resolve({ server, port: server.address().port, url: 'http://127.0.0.1:' + server.address().port + '/' })
    })
  })
}

if (process.argv[1] && process.argv[1].endsWith('test-page-server.mjs')) {
  const { port, url } = await startPageServer(Number(process.argv[2]) || 0)
  console.log('测试页已启动：' + url)
  console.log('（Ctrl+C 停止）')
  void port
}
