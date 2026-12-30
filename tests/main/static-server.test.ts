import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startStaticServer } from '../../src/main/static-server.ts'

function request(
  port: number,
  path: string,
  options: { method?: string; headers?: Record<string, string> } = {}
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, path, method: options.method ?? 'GET', headers: options.headers },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (chunk: Buffer) => chunks.push(chunk))
        res.on('end', () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks)
          })
        )
      }
    )
    req.on('error', reject)
    req.end()
  })
}

test('静态服务：index、目录列表、MIME、HEAD 与 Range', async () => {
  const base = mkdtempSync(join(tmpdir(), 'toolset-static-'))
  const root = join(base, 'share')
  mkdirSync(join(root, 'sub'), { recursive: true })
  writeFileSync(join(root, 'index.html'), '<h1>首页</h1>')
  writeFileSync(join(root, 'data.txt'), '0123456789')
  writeFileSync(join(root, 'sub', 'hello.txt'), 'hello 世界')
  writeFileSync(join(root, 'sub', 'pic.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>')
  writeFileSync(join(base, 'secret.txt'), 'outside secret')

  const server = await startStaticServer(root)
  try {
    const home = await request(server.port, '/')
    assert.equal(home.status, 200)
    assert.match(String(home.headers['content-type']), /text\/html/)
    assert.equal(home.body.toString(), '<h1>首页</h1>')

    const head = await request(server.port, '/data.txt', { method: 'HEAD' })
    assert.equal(head.status, 200)
    assert.equal(head.headers['content-length'], '10')
    assert.equal(head.body.length, 0)

    const range = await request(server.port, '/data.txt', { headers: { range: 'bytes=2-5' } })
    assert.equal(range.status, 206)
    assert.equal(range.headers['content-range'], 'bytes 2-5/10')
    assert.equal(range.headers['content-length'], '4')
    assert.equal(range.body.toString(), '2345')

    const suffix = await request(server.port, '/data.txt', { headers: { range: 'bytes=-3' } })
    assert.equal(suffix.status, 206)
    assert.equal(suffix.body.toString(), '789')

    const open = await request(server.port, '/data.txt', { headers: { range: 'bytes=7-' } })
    assert.equal(open.status, 206)
    assert.equal(open.headers['content-range'], 'bytes 7-9/10')

    const invalid = await request(server.port, '/data.txt', { headers: { range: 'bytes=20-' } })
    assert.equal(invalid.status, 416)
    assert.equal(invalid.headers['content-range'], 'bytes */10')

    const listing = await request(server.port, '/sub/')
    assert.equal(listing.status, 200)
    assert.match(String(listing.headers['content-type']), /text\/html/)
    assert.match(listing.body.toString(), /hello\.txt/)
    assert.match(listing.body.toString(), /href="pic\.svg"/)

    const nested = await request(server.port, '/sub/hello.txt')
    assert.equal(nested.status, 200)
    assert.match(String(nested.headers['content-type']), /text\/plain/)
    assert.equal(nested.body.toString(), 'hello 世界')

    const svg = await request(server.port, '/sub/pic.svg')
    assert.equal(svg.headers['content-type'], 'image/svg+xml; charset=utf-8')

    const missing = await request(server.port, '/sub/nope.txt')
    assert.equal(missing.status, 404)

    const post = await request(server.port, '/data.txt', { method: 'POST' })
    assert.equal(post.status, 405)
    assert.equal(post.headers.allow, 'GET, HEAD')

    // 目录穿越：编码的 .. 不能读到共享目录之外
    for (const path of ['/..%2fsecret.txt', '/sub/..%2f..%2fsecret.txt', '/%2e%2e%2fsecret.txt']) {
      const blocked = await request(server.port, path)
      assert.ok(blocked.status === 403 || blocked.status === 404, `${path} => ${blocked.status}`)
      assert.equal(blocked.body.toString().includes('outside secret'), false)
    }
  } finally {
    await server.close()
    rmSync(base, { recursive: true, force: true })
  }
})

test('静态服务：空目录列表、隐藏文件不列出与非法根目录', async () => {
  const base = mkdtempSync(join(tmpdir(), 'toolset-static-'))
  const root = join(base, 'empty')
  mkdirSync(root, { recursive: true })
  writeFileSync(join(root, '.hidden'), 'x')
  const server = await startStaticServer(root)
  try {
    const listing = await request(server.port, '/')
    assert.equal(listing.status, 200)
    assert.match(listing.body.toString(), /目录 \//)
    assert.equal(listing.body.toString().includes('.hidden'), false)
    // 隐藏文件不列出但仍可直接访问
    const hidden = await request(server.port, '/.hidden')
    assert.equal(hidden.status, 200)
    assert.equal(hidden.body.toString(), 'x')
  } finally {
    await server.close()
    rmSync(base, { recursive: true, force: true })
  }

  await assert.rejects(() => startStaticServer(base), /目录不存在或不是文件夹/)
  await assert.rejects(() => startStaticServer(''), /缺少共享目录路径/)
})
