import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import net from 'node:net'
import { gunzipSync, gzipSync } from 'node:zlib'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  buildTunnelArgs,
  explainSshError,
  extractTunnelUrl,
  isPreferredTunnelUrl,
  normalizeCustomUrl,
  parseCustomTarget,
  rewriteLocationHeader
} from '../../src/shared/tunnel.ts'
import { acceptsGzip, startProxy } from '../../src/main/tunnel-proxy.ts'
import { resolveSshPath, start, status, stop } from '../../src/main/ssh-tunnel.ts'

function listen(server: http.Server, host = '127.0.0.1'): Promise<number> {
  return new Promise((resolve) => {
    server.listen(0, host, () => {
      const address = server.address()
      resolve(typeof address === 'object' && address ? address.port : 0)
    })
  })
}

function close(server: http.Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()))
}

function request(
  port: number,
  path: string,
  headers: Record<string, string> = {}
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path, headers }, (res) => {
      let body = ''
      res.setEncoding('utf8')
      res.on('data', (chunk: string) => {
        body += chunk
      })
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }))
    })
    req.on('error', reject)
    req.end()
  })
}

function rawRequest(
  port: number,
  path: string,
  headers: Record<string, string> = {}
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path, headers }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (chunk: Buffer) => chunks.push(chunk))
      res.on('end', () =>
        resolve({
          status: res.statusCode ?? 0,
          headers: res.headers,
          body: Buffer.concat(chunks)
        })
      )
    })
    req.on('error', reject)
    req.end()
  })
}

test('parseCustomTarget：只接受 user@host[:port]，拒绝选项注入与非法端口', () => {
  assert.deepEqual(parseCustomTarget('me@vps.example.com'), {
    user: 'me',
    host: 'vps.example.com',
    port: 22
  })
  assert.deepEqual(parseCustomTarget(' root@203.0.113.9:2222 '), {
    user: 'root',
    host: '203.0.113.9',
    port: 2222
  })
  assert.throws(() => parseCustomTarget(''), /请填写自定义 SSH 目标/)
  assert.throws(() => parseCustomTarget('-oProxyCommand=calc'), /user@host/)
  assert.throws(() => parseCustomTarget('me@host -oProxyCommand=calc'), /user@host/)
  assert.throws(() => parseCustomTarget('host.example.com'), /user@host/)
  assert.throws(() => parseCustomTarget('me@host:abc'), /SSH 端口无效/)
  assert.throws(() => parseCustomTarget('me@host:70000'), /SSH 端口无效/)
  assert.throws(() => parseCustomTarget('bad user@host'), /user@host/)
})

test('normalizeCustomUrl：只收 http(s)，归一化成 origin', () => {
  assert.equal(normalizeCustomUrl(''), '')
  assert.equal(normalizeCustomUrl(' https://dev.example.com/path?x=1 '), 'https://dev.example.com')
  assert.equal(normalizeCustomUrl('http://dev.example.com:8080/'), 'http://dev.example.com:8080')
  assert.throws(() => normalizeCustomUrl('dev.example.com'), /公网地址格式不正确/)
  assert.throws(() => normalizeCustomUrl('ftp://dev.example.com'), /只支持 http/)
})

test('buildTunnelArgs：三家服务商的参数与转发目标', () => {
  const lhr = buildTunnelArgs('localhost.run', 45678)
  assert.equal(lhr[lhr.length - 1], 'nokey@localhost.run')
  assert.equal(lhr[lhr.indexOf('-p') + 1], '22')
  assert.equal(lhr[lhr.indexOf('-R') + 1], '80:127.0.0.1:45678')
  assert.ok(lhr.includes('StrictHostKeyChecking=accept-new'))
  assert.ok(lhr.includes('ExitOnForwardFailure=yes'))
  // 不能带 -N：要运行远端 shell 隧道服务才会打印公网地址
  assert.ok(lhr.includes('-T') && !lhr.includes('-N'))

  const pinggy = buildTunnelArgs('pinggy', 45678)
  assert.equal(pinggy[pinggy.length - 1], 'free.pinggy.io')
  assert.equal(pinggy[pinggy.indexOf('-p') + 1], '443')
  assert.equal(pinggy[pinggy.indexOf('-R') + 1], '0:127.0.0.1:45678')

  const custom = buildTunnelArgs(
    'custom',
    45678,
    { user: 'me', host: 'vps.example.com', port: 2222 },
    8080
  )
  assert.equal(custom[custom.length - 1], 'me@vps.example.com')
  assert.equal(custom[custom.indexOf('-p') + 1], '2222')
  assert.equal(custom[custom.indexOf('-R') + 1], '8080:127.0.0.1:45678')
  // 默认远端端口 80
  const customDefault = buildTunnelArgs('custom', 45678, {
    user: 'me',
    host: 'vps.example.com',
    port: 22
  })
  assert.equal(customDefault[customDefault.indexOf('-R') + 1], '80:127.0.0.1:45678')
  assert.throws(
    () =>
      buildTunnelArgs('custom', 45678, { user: 'me', host: 'vps.example.com', port: 22 }, 70000),
    /远端端口无效/
  )

  assert.throws(() => buildTunnelArgs('custom', 45678), /缺少自定义 SSH 目标/)
  // 转发目标永远是回环地址，不再向局域网监听
  for (const args of [lhr, pinggy, custom]) {
    assert.ok(args.join(' ').includes('127.0.0.1'))
    assert.ok(!args.join(' ').includes('0.0.0.0'))
  }
})

test('extractTunnelUrl：免注册服务强制 https，自定义目标跳过本机地址', () => {
  assert.equal(
    extractTunnelUrl(
      'a1b2c3d4e5f6.lhr.life tunneled with tls termination, https://a1b2c3d4e5f6.lhr.life',
      'localhost.run'
    ),
    'https://a1b2c3d4e5f6.lhr.life'
  )
  assert.equal(
    extractTunnelUrl('http://yqycl-98-162-69-48.a.free.pinggy.link', 'pinggy'),
    'https://yqycl-98-162-69-48.a.free.pinggy.link'
  )
  // 新版 Pinggy 同时给两个地址，优先选 run.pinggy-free.link
  assert.equal(
    extractTunnelUrl(
      'https://dvvzq-1-2-3-4.free.pinggy.net\nhttps://vlvmn-1-2-3-4.run.pinggy-free.link\n',
      'pinggy'
    ),
    'https://vlvmn-1-2-3-4.run.pinggy-free.link'
  )
  assert.equal(
    extractTunnelUrl('https://dvvzq-1-2-3-4.free.pinggy.net', 'pinggy'),
    'https://dvvzq-1-2-3-4.free.pinggy.net'
  )
  // 官网提示里的 dashboard 地址不能当成隧道地址
  assert.equal(extractTunnelUrl('https://dashboard.pinggy.io', 'pinggy'), null)
  assert.equal(isPreferredTunnelUrl('https://a.run.pinggy-free.link', 'pinggy'), true)
  assert.equal(isPreferredTunnelUrl('https://a.free.pinggy.net', 'pinggy'), false)
  assert.equal(isPreferredTunnelUrl('https://abc.lhr.life', 'localhost.run'), true)
  assert.equal(
    extractTunnelUrl('http://yqycl-98-162-69-48.a.free.pinggy.link', 'localhost.run'),
    null
  )
  assert.equal(extractTunnelUrl('Welcome to localhost.run!', 'localhost.run'), null)

  assert.equal(extractTunnelUrl('http://127.0.0.1:5173/login', 'custom'), null)
  assert.equal(extractTunnelUrl('ssh: connect to host localhost port 22', 'custom'), null)
  assert.equal(
    extractTunnelUrl('tunnel at https://dev.example.com/demo/', 'custom'),
    'https://dev.example.com/demo'
  )
  // 同时出现 http 与 https 时优先 https
  assert.equal(
    extractTunnelUrl('http://dev.example.com then https://dev.example.com', 'custom'),
    'https://dev.example.com'
  )
})

test('rewriteLocationHeader：公网访问时改回 https 公网域名，本机直连不改', () => {
  assert.equal(
    rewriteLocationHeader('http://127.0.0.1:5173/login?next=1', 5173, 'abc.lhr.life', 'https'),
    'https://abc.lhr.life/login?next=1'
  )
  assert.equal(
    rewriteLocationHeader('http://localhost:5173', 5173, 'abc.lhr.life', 'https'),
    'https://abc.lhr.life'
  )
  assert.equal(rewriteLocationHeader('/login', 5173, 'abc.lhr.life', 'https'), '/login')
  assert.equal(
    rewriteLocationHeader('http://127.0.0.1:5174/x', 5173, 'abc.lhr.life', 'https'),
    'http://127.0.0.1:5174/x'
  )
  assert.equal(
    rewriteLocationHeader('https://example.com/a', 5173, 'abc.lhr.life', 'https'),
    'https://example.com/a'
  )
  assert.equal(
    rewriteLocationHeader('http://127.0.0.1:5173/x', 5173, '127.0.0.1:4000', 'https'),
    'http://127.0.0.1:5173/x'
  )
})

test('explainSshError：常见报错翻成可照做的提示', () => {
  assert.match(explainSshError('Permission denied (publickey).'), /认证被拒绝/)
  assert.match(explainSshError('ssh: Could not resolve hostname a.pinggy.io'), /无法解析/)
  assert.match(
    explainSshError('Warning: remote port forwarding failed for listen port 80'),
    /端口转发失败/
  )
  assert.match(explainSshError('ssh: connect to host localhost.run: Connection timed out'), /443/)
  assert.match(explainSshError('something odd happened'), /SSH 隧道异常：something odd happened/)
  assert.match(explainSshError(''), /SSH 进程异常退出/)
})

test('resolveSshPath：按顺序找系统自带 ssh，找不到返回 null', () => {
  const found = resolveSshPath(
    { WINDIR: 'D:\\Win' },
    (path) => path === 'D:\\Win\\System32\\OpenSSH\\ssh.exe'
  )
  assert.equal(found, 'D:\\Win\\System32\\OpenSSH\\ssh.exe')
  assert.equal(
    resolveSshPath({ WINDIR: 'D:\\Win' }, (path) => path === '/usr/bin/ssh'),
    '/usr/bin/ssh'
  )
  assert.equal(
    resolveSshPath({ WINDIR: 'D:\\Win' }, () => false),
    null
  )
})

test('本地代理：改写 Host、Location 与 WebSocket 升级', async () => {
  let upstreamPort = 0
  const upstream = http.createServer((req, res) => {
    if (req.url === '/redir') {
      res.writeHead(302, { Location: `http://127.0.0.1:${upstreamPort}/next` })
      res.end()
      return
    }
    res.writeHead(200, {
      'content-type': 'text/plain',
      'x-seen-host': req.headers.host ?? '',
      'x-seen-proto': String(req.headers['x-forwarded-proto'] ?? '')
    })
    res.end('hello-proxy')
  })
  upstream.on('upgrade', (_req, socket) => {
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n'
    )
    socket.on('data', (chunk) => socket.write(chunk))
    // 真实 WebSocket 服务在收到对端 FIN 后会自己收起；测试里补上同样的行为。
    socket.on('end', () => socket.destroy())
  })
  const targetPort = await listen(upstream)
  upstreamPort = targetPort

  const proxy = await startProxy(targetPort)
  try {
    assert.ok(proxy.port > 0 && proxy.port <= 65535)

    // 经由公网域名访问（Host 是隧道域名）：Host 改写成 localhost:<目标端口>，避免 allowedHosts 拦截
    const direct = await request(proxy.port, '/hello', { host: 'demo.lhr.life' })
    assert.equal(direct.status, 200)
    assert.equal(direct.body, 'hello-proxy')
    assert.equal(direct.headers['x-seen-host'], `localhost:${targetPort}`)
    assert.equal(direct.headers['x-seen-proto'], 'https')

    // 上游重定向写死 127.0.0.1:<目标端口>，改成公网 https 地址
    const redir = await request(proxy.port, '/redir', { host: 'demo.lhr.life' })
    assert.equal(redir.status, 302)
    assert.equal(redir.headers.location, 'https://demo.lhr.life/next')

    // 直接本机访问代理时（Host 是回环地址）不改写重定向
    const local = await request(proxy.port, '/redir')
    assert.equal(local.status, 302)
    assert.equal(local.headers.location, `http://127.0.0.1:${targetPort}/next`)

    const upgradeReply = await new Promise<string>((resolve, reject) => {
      const socket = net.connect(proxy.port, '127.0.0.1')
      let buffer = ''
      let pinged = false
      const timer = setTimeout(() => {
        socket.destroy()
        reject(new Error('upgrade 超时'))
      }, 4000)
      socket.on('connect', () => {
        socket.write(
          `GET /ws HTTP/1.1\r\nHost: demo.lhr.life\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n`
        )
      })
      socket.on('data', (chunk) => {
        buffer += chunk.toString()
        if (!pinged && buffer.includes('\r\n\r\n')) {
          pinged = true
          socket.write('ping')
        }
        if (buffer.includes('\r\n\r\nping')) {
          clearTimeout(timer)
          socket.destroy()
          resolve(buffer)
        }
      })
      socket.on('error', (error) => {
        clearTimeout(timer)
        reject(error)
      })
    })
    assert.match(upgradeReply, /101 Switching Protocols/)
    assert.match(upgradeReply, /ping/)
  } finally {
    await proxy.close()
    await close(upstream)
  }

  const idle = http.createServer()
  const idlePort = await listen(idle)
  await close(idle)
  await assert.rejects(() => startProxy(idlePort), /没有服务在监听/)
  await assert.rejects(() => startProxy(0), /端口号无效/)
})

test('acceptsGzip：识别 gzip 与 q=0', () => {
  assert.equal(acceptsGzip('gzip, deflate, br'), true)
  assert.equal(acceptsGzip('GZIP'), true)
  assert.equal(acceptsGzip('deflate, gzip;q=0.5'), true)
  assert.equal(acceptsGzip('gzip;q=0'), false)
  assert.equal(acceptsGzip('gzip; q=0.0'), false)
  assert.equal(acceptsGzip('deflate, br'), false)
  assert.equal(acceptsGzip(undefined), false)
  assert.equal(acceptsGzip(['br', 'gzip']), true)
})

test('本地代理：对可压缩响应 gzip，小响应与已压缩响应原样透传', async () => {
  const bigJs = `console.log(${JSON.stringify('x'.repeat(4000))});\n`
  const rawGzip = gzipSync(Buffer.from('already-compressed-payload-'.repeat(200)))
  const upstream = http.createServer((req, res) => {
    if (req.url === '/app.js') {
      res.writeHead(200, {
        'content-type': 'application/javascript; charset=utf-8',
        'content-length': Buffer.byteLength(bigJs)
      })
      res.end(bigJs)
      return
    }
    if (req.url === '/small.txt') {
      res.writeHead(200, { 'content-type': 'text/plain', 'content-length': 2 })
      res.end('hi')
      return
    }
    if (req.url === '/pre.js') {
      res.writeHead(200, {
        'content-type': 'application/javascript',
        'content-encoding': 'gzip',
        'content-length': rawGzip.length
      })
      res.end(rawGzip)
      return
    }
    res.writeHead(404)
    res.end()
  })
  const targetPort = await listen(upstream)
  const proxy = await startProxy(targetPort)
  try {
    const zipped = await rawRequest(proxy.port, '/app.js', {
      host: 'demo.lhr.life',
      'accept-encoding': 'gzip, deflate, br'
    })
    assert.equal(zipped.status, 200)
    assert.equal(zipped.headers['content-encoding'], 'gzip')
    assert.equal(zipped.headers['content-length'], undefined)
    assert.match(String(zipped.headers.vary), /Accept-Encoding/i)
    assert.equal(gunzipSync(zipped.body).toString(), bigJs)
    assert.ok(zipped.body.length < bigJs.length / 5)

    const identity = await rawRequest(proxy.port, '/app.js', { host: 'demo.lhr.life' })
    assert.equal(identity.headers['content-encoding'], undefined)
    assert.equal(identity.body.toString(), bigJs)

    const refused = await rawRequest(proxy.port, '/app.js', {
      host: 'demo.lhr.life',
      'accept-encoding': 'gzip;q=0'
    })
    assert.equal(refused.headers['content-encoding'], undefined)

    const small = await rawRequest(proxy.port, '/small.txt', {
      host: 'demo.lhr.life',
      'accept-encoding': 'gzip'
    })
    assert.equal(small.headers['content-encoding'], undefined)
    assert.equal(small.body.toString(), 'hi')

    const pre = await rawRequest(proxy.port, '/pre.js', {
      host: 'demo.lhr.life',
      'accept-encoding': 'gzip'
    })
    assert.equal(pre.headers['content-encoding'], 'gzip')
    assert.deepEqual(pre.body, rawGzip)
  } finally {
    await proxy.close()
    await close(upstream)
  }
})

test('start：非法输入与服务未启动时直接拒绝，不残留状态', async () => {
  await assert.rejects(() => start('abc'), /端口号无效/)
  await assert.rejects(() => start({ targetPort: 5173, provider: 'nope' }), /不支持的隧道服务/)
  await assert.rejects(
    () => start({ targetPort: 5173, provider: 'custom', customTarget: '-oProxyCommand=x' }),
    /user@host/
  )
  await assert.rejects(
    () =>
      start({
        targetPort: 5173,
        provider: 'custom',
        customTarget: 'me@example.com',
        customRemotePort: 70000
      }),
    /远端端口无效/
  )

  const idle = http.createServer()
  const port = await listen(idle)
  await close(idle)
  await assert.rejects(
    () => start({ targetPort: port, provider: 'localhost.run' }),
    /没有服务在监听/
  )
  await stop()
  assert.equal(status(), null)
})

test('start：共享目录不存在或不是目录时拒绝', async () => {
  const missing = join(tmpdir(), `toolset-no-such-dir-${Date.now()}-${Math.random()}`)
  await assert.rejects(() => start({ staticDir: missing }), /目录不存在或不是文件夹/)
  // 共享目录模式不要求填端口，但仍会校验服务商相关的自定义参数
  await assert.rejects(
    () => start({ staticDir: missing, provider: 'custom', customTarget: '-oProxy=x' }),
    /user@host/
  )
  await assert.rejects(() => start({ staticDir: missing, provider: 'nope' }), /不支持的隧道服务/)
  await stop()
  assert.equal(status(), null)
})
