/**
 * 一次性冒烟检查：确认页面能加载、Jenkins 页能进、实例存储可用。
 *
 * 不连任何服务，只验证本地这一侧。真实 Jenkins 由使用者自己配。
 *
 * 用法：node scripts/smoke-jenkins.mjs
 */
const res = await fetch('http://127.0.0.1:9222/json/list')
const page = (await res.json()).find((item) => item.type === 'page')
if (!page) throw new Error('没有找到页面，先带 --remote-debugging-port=9222 启动应用')

const ws = new WebSocket(page.webSocketDebuggerUrl)
let nextId = 1
const pending = new Map()
const errors = []

ws.addEventListener('message', (event) => {
  const msg = JSON.parse(event.data)
  if (msg.id && pending.has(msg.id)) {
    const { resolve, reject } = pending.get(msg.id)
    pending.delete(msg.id)
    if (msg.error) reject(new Error(JSON.stringify(msg.error)))
    else resolve(msg.result)
    return
  }
  if (msg.method === 'Runtime.exceptionThrown') {
    errors.push(msg.params.exceptionDetails.text)
  }
  if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
    errors.push((msg.params.args ?? []).map((a) => a.value ?? a.description ?? a.type).join(' '))
  }
})

await new Promise((resolve, reject) => {
  ws.addEventListener('open', resolve)
  ws.addEventListener('error', reject)
})

function send(method, params = {}) {
  const id = nextId++
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject })
    ws.send(JSON.stringify({ id, method, params }))
  })
}

async function evaluate(expression) {
  const result = await send('Runtime.evaluate', {
    expression,
    awaitPromise: true,
    returnByValue: true
  })
  if (result.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails))
  return result.result.value
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
await send('Runtime.enable')

let failed = false
function check(name, ok, detail = '') {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`)
  if (!ok) failed = true
}

await evaluate(`(() => {
  const target = [...document.querySelectorAll('nav.nav button')]
    .find((b) => b.textContent.trim() === 'Jenkins')
  if (!target) throw new Error('侧栏没有 Jenkins')
  target.click()
  return true
})()`)
await sleep(700)

check(
  '能进 Jenkins 页',
  (await evaluate(`document.querySelector('main h1')?.textContent?.trim()`)) === 'Jenkins'
)

// 已经配过实例时页面直接进 job 区，不再是「添加实例」的空状态。
const hasInstance = await evaluate(
  `window.toolset.jenkinsInstances().then((r) => r.ok && r.data.length > 0)`
)

if (hasInstance) {
  const inst = await evaluate(`window.toolset.jenkinsInstances().then((r) => r.data[0])`)
  console.log(`      实例：${inst.name}  ${inst.url}  Token=${inst.hasToken ? '已保存' : '无'}`)
  check('返回里没有 tokenEnc 字段', !('tokenEnc' in inst))
  check('页面显示实例下拉', await evaluate(`Boolean(document.querySelector('main .jselect'))`))

  const tested = await evaluate(`window.toolset.jenkinsTest(${JSON.stringify(inst.id)})`)
  check(
    '测试连接',
    tested.ok === true,
    tested.ok ? `根目录 ${tested.data.jobCount} 个条目` : tested.error
  )

  if (tested.ok) {
    const root = await evaluate(`window.toolset.jenkinsJobs(${JSON.stringify(inst.id)}, '')`)
    check('列根目录', root.ok === true, root.ok ? `${root.data.length} 个条目` : root.error)
    if (root.ok) {
      for (const job of root.data.slice(0, 3)) {
        if (job.folder) {
          const next = await evaluate(
            `window.toolset.jenkinsJobs(${JSON.stringify(inst.id)}, ${JSON.stringify(job.url)})`
          )
          check(
            `进入文件夹 ${job.name}`,
            next.ok === true,
            next.ok ? `${next.data.length} 个子条目` : next.error
          )
        } else {
          const detail = await evaluate(
            `window.toolset.jenkinsParams(${JSON.stringify(inst.id)}, ${JSON.stringify(job.url)})`
          )
          check(
            `读 job 参数 ${job.name}`,
            detail.ok === true,
            detail.ok ? `${detail.data.length} 个参数` : detail.error
          )
        }
      }
    }
  }
} else {
  check(
    '无实例，显示添加入口',
    await evaluate(
      `[...document.querySelectorAll('main button')].some((b) => b.textContent.includes('添加实例'))`
    )
  )
}

// 打开表单，确认字段齐全
await evaluate(`(() => {
  const add = [...document.querySelectorAll('main button')].find(
    (b) => b.textContent.includes('添加实例') || b.textContent.trim() === '新增'
  )
  if (!add) throw new Error('找不到新增入口')
  add.click()
  return true
})()`)
await sleep(500)

const fields = await evaluate(`(() => {
  const form = document.querySelector('main .confirm')
  if (!form) return null
  const labels = [...form.querySelectorAll('.field span')].map((s) => s.textContent.trim())
  return {
    labels,
    hasPassword: Boolean(form.querySelector('input[type=password]')),
    hasCheckbox: Boolean(form.querySelector('input[type=checkbox]')),
    hasSave: [...form.querySelectorAll('button')].some((b) => b.textContent.includes('保存'))
  }
})()`)
check(
  '表单有名称/地址/用户名/Token 四个字段',
  fields && ['名称', '地址', '用户名', 'API Token'].every((k) => fields.labels.includes(k)),
  JSON.stringify(fields?.labels)
)
check('Token 是密码框', fields?.hasPassword === true)
check('有自签证书勾选', fields?.hasCheckbox === true)
check('有保存按钮', fields?.hasSave === true)

// 空 Token 必须被拒
const emptyToken = await evaluate(`window.toolset.jenkinsSaveInstance({
  id: '', name: 'x', url: 'http://127.0.0.1:18081', username: 'u', token: '', allowInsecureTls: false
})`)
check('空 Token 被拒绝', emptyToken.ok === false, emptyToken.error ?? '')

// 非法地址必须被拒
const badUrl = await evaluate(`window.toolset.jenkinsSaveInstance({
  id: '', name: 'x', url: 'ftp://x', username: 'u', token: 't', allowInsecureTls: false
})`)
check('非 http 地址被拒绝', badUrl.ok === false, badUrl.error ?? '')

// 存一个不可达的实例，确认保存本身能过、且返回里没有 token
const saved = await evaluate(`window.toolset.jenkinsSaveInstance({
  id: '', name: '冒烟测试', url: 'http://127.0.0.1:18081/jenkins',
  username: 'u', token: 'secret-token-123', allowInsecureTls: false
})`)
check('能保存实例', saved.ok === true, saved.ok ? '' : saved.error)
if (saved.ok) {
  check('返回不含 token 明文', !JSON.stringify(saved.data).includes('secret-token-123'))
  check('hasToken 为 true', saved.data.at(-1)?.hasToken === true)

  const id = saved.data.at(-1).id

  // 连不上时给中文原因。用 18081：1 号端口是 Chromium 禁用端口，测不到连接失败。
  const dead = await evaluate(`window.toolset.jenkinsTest(${JSON.stringify(id)})`)
  check(
    '连不上报中文',
    dead.ok === false && /连不上|解析失败|超时|禁用/.test(dead.error),
    dead.error ?? ''
  )

  // 路径边界：/jenkins-evil 不能过
  const evil = await evaluate(
    `window.toolset.jenkinsJobs(${JSON.stringify(id)}, 'http://127.0.0.1:18081/jenkins-evil/job/x/')`
  )
  check(
    '同源但不同目录被拒绝',
    evil.ok === false && evil.error.includes('不属于该实例'),
    evil.error ?? ''
  )

  // 同实例下的子路径要通过校验（这里会因连不上而失败，但错误不该是「不属于该实例」）
  const inside = await evaluate(
    `window.toolset.jenkinsJobs(${JSON.stringify(id)}, 'http://127.0.0.1:18081/jenkins/job/x/')`
  )
  check(
    '同实例子路径通过地址校验',
    inside.ok === false && !inside.error.includes('不属于该实例'),
    inside.error ?? ''
  )

  await evaluate(`window.toolset.jenkinsRemoveInstance(${JSON.stringify(id)})`)
}

check('渲染进程没有报错', errors.length === 0, errors.slice(0, 3).join(' | '))

ws.close()
console.log(failed ? '\n有失败项' : '\n全部通过')
process.exitCode = failed ? 1 : 0
