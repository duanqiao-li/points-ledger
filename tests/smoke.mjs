// 冒烟测试：把 server.mjs 拉起来，用真实 HTTP 请求验底线。
// 跑法：node tests/smoke.mjs   全过 exit 0，有任何一条挂了 exit 1。
// 不引任何测试框架 —— Node 18+ 自带 fetch 就够了。

import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { rm } from 'node:fs/promises'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')
const PORT = Number(process.env.TEST_PORT) || 3107
const base = `http://127.0.0.1:${PORT}`

// 测试用独立的临时数据文件，绝不碰你自己的 data.json
const DATA = join(here, '.tmp-data.json')

let pass = 0
let fail = 0

function ok(name) {
  pass++
  console.log(`PASS  ${name}`)
}

function bad(name, detail) {
  fail++
  console.log(`FAIL  ${name}`)
  if (detail) console.log(`      ${detail}`)
}

async function waitReady(ms = 8000) {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`${base}/api/activities`)
      if (r.ok) return true
    } catch {
      // 还没起来，继续等
    }
    await new Promise(r => setTimeout(r, 120))
  }
  return false
}

// ---------- 起停服务（第 3 课起要能重启验证数据还在） ----------

let child = null

function start() {
  child = spawn(process.execPath, ['server.mjs'], {
    cwd: root,
    env: { ...process.env, PORT: String(PORT), DATA_FILE: DATA },
    stdio: 'ignore',
  })
  return child
}

function stop() {
  if (!child) return
  try {
    child.kill()
  } catch {
    // 已经退了
  }
  child = null
}

// 杀掉并等它真的退出，否则端口没释放、下一个服务起不来
async function stopAndWait() {
  const c = child
  if (!c) return
  const exited = new Promise(resolve => c.once('exit', resolve))
  try {
    c.kill()
  } catch {
    // 已经退了
  }
  await Promise.race([exited, new Promise(r => setTimeout(r, 3000))])
  child = null
}

function finish(code) {
  stop()
  console.log(`\n${pass} passed, ${fail} failed`)
  process.exit(code)
}

process.on('exit', stop)
process.on('SIGINT', async () => {
  await stopAndWait()
  process.exit(130)
})

// 上一轮残留的数据文件会让「首次启动写入初始数据」这条判断失真，先删
await rm(DATA, { force: true })
await rm(`${DATA}.tmp`, { force: true })

start()

if (!(await waitReady())) {
  bad('服务能在 8 秒内启动', `没有在 ${PORT} 上监听到 /api/activities`)
  finish(1)
}

// 1) 列表接口的字段是前端依赖的契约，缺一个字段页面就白屏
{
  const r = await fetch(`${base}/api/activities`)
  const list = await r.json()
  const need = ['id', 'title', 'capacity', 'joined', 'points']
  const missing = Array.isArray(list)
    ? [...new Set(list.flatMap(a => need.filter(k => !(k in a))))]
    : need
  if (Array.isArray(list) && list.length > 0 && missing.length === 0) {
    ok(`GET /api/activities 返回 ${list.length} 个活动且字段齐全`)
  } else {
    bad('GET /api/activities 字段齐全', `missing=${JSON.stringify(missing)}`)
  }
}

// 2) 名额用完之后必须拒绝 —— 这条就是「不超卖」
{
  const r = await fetch(`${base}/api/activities/1/join`, { method: 'POST' })
  const first = await r.json()
  if (r.status === 200 && first.ok) ok('第 1 次报名成功（200）')
  else bad('第 1 次报名成功', `status=${r.status} body=${JSON.stringify(first)}`)

  const r2 = await fetch(`${base}/api/activities/1/join`, { method: 'POST' })
  const second = await r2.json()
  if (r2.status === 200 && second.joined === 2) ok('第 2 次报名成功（joined=2）')
  else bad('第 2 次报名成功', `status=${r2.status} body=${JSON.stringify(second)}`)

  const r3 = await fetch(`${base}/api/activities/1/join`, { method: 'POST' })
  const third = await r3.json()
  if (r3.status === 409) ok('第 3 次报名被拒（409 名额已满）')
  else bad('第 3 次报名被拒', `status=${r3.status} body=${JSON.stringify(third)}`)
}

// 3) 不存在的活动要 404，不能 200
{
  const r = await fetch(`${base}/api/activities/999/join`, { method: 'POST' })
  if (r.status === 404) ok('报名不存在的活动返回 404')
  else bad('报名不存在的活动返回 404', `status=${r.status}`)
}

// 4) 乱敲地址不能把服务打挂
{
  const r = await fetch(`${base}/nope`)
  if (r.status === 404) ok('未知路径返回 404（服务仍存活）')
  else bad('未知路径返回 404', `status=${r.status}`)
}

// 5) 第 5 课：页面从 server.mjs 里拆到 public/，静态资源要真的能取到
{
  const html = await fetch(`${base}/`)
  const text = await html.text()
  if (html.status === 200 && /活动积分台账/.test(text) && /\/app\.js/.test(text)) {
    ok('GET / 返回页面且引用了 /app.js')
  } else {
    bad('GET / 返回页面', `status=${html.status} len=${text.length}`)
  }

  const js = await fetch(`${base}/app.js`)
  if (js.status === 200 && /async function refresh/.test(await js.text())) ok('GET /app.js 返回前端脚本')
  else bad('GET /app.js', `status=${js.status}`)

  // 白名单之外的文件不能读，防止目录遍历
  const nope = await fetch(`${base}/../data.json`)
  if (nope.status === 404) ok('白名单外的路径返回 404')
  else bad('白名单外路径应 404', `status=${nope.status}`)
}

// 6) 第 3 课的验收：杀掉进程再起来，报名记录还在
{
  await stopAndWait()
  start()
  if (!(await waitReady())) {
    bad('服务能重启', '重启后 8 秒内没起来')
    finish(1)
  }
  const list = await (await fetch(`${base}/api/activities`)).json()
  const a1 = list.find(a => a.id === 1)
  if (a1 && a1.joined === 2) ok('重启后活动 1 仍有 2 人（data.json 生效）')
  else bad('重启后报名记录还在', `joined=${a1 && a1.joined}`)

  // 满了的状态重启后依然得满：再报一次必须 409
  const r = await fetch(`${base}/api/activities/1/join`, { method: 'POST' })
  if (r.status === 409) ok('重启后活动 1 仍是满的（409）')
  else bad('重启后仍是满的', `status=${r.status}`)
}

// 6) 第 4 课：台账只增不改 + 冲正
const ME = 'u-test-1'
let firstLedgerId = null
{
  const r = await fetch(`${base}/api/ledger`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ userId: ME, activityId: 1, amount: 3, reason: '志愿服务完结核发' }),
  })
  const d = await r.json()
  if (r.status === 201 && d.total === 3 && d.entry.amount === 3) {
    ok('入账 +3 成功（201，总分 3）')
    firstLedgerId = d.entry.id
  } else {
    bad('入账 +3', `status=${r.status} body=${JSON.stringify(d)}`)
  }
}

// 冲正：不修改原条目，追加一条负数并指回它
{
  const r = await fetch(`${base}/api/ledger/${firstLedgerId}/reverse`, { method: 'POST' })
  const d = await r.json()
  const origin = (await (await fetch(`${base}/api/ledger?userId=${ME}`)).json()).entries
    .find(e => e.id === firstLedgerId)
  const okReverse = r.status === 201 && d.total === 0 && d.entry.amount === -3 && d.entry.refId === firstLedgerId
  if (okReverse && origin && origin.amount === 3) {
    ok('冲正后总分为 0，且原条目仍是 +3（没有被改写）')
  } else {
    bad('冲正', `status=${r.status} body=${JSON.stringify(d)} origin=${JSON.stringify(origin)}`)
  }
}

// 同一条重复冲正必须拒绝
{
  const r = await fetch(`${base}/api/ledger/${firstLedgerId}/reverse`, { method: 'POST' })
  if (r.status === 409) ok('重复冲正返回 409')
  else bad('重复冲正返回 409', `status=${r.status}`)
}

// 冲正不存在的条目要 404
{
  const r = await fetch(`${base}/api/ledger/999999/reverse`, { method: 'POST' })
  if (r.status === 404) ok('冲正不存在的条目返回 404')
  else bad('冲正不存在的条目返回 404', `status=${r.status}`)
}

// 台账禁止改、禁止删 —— 必须 405，不能静默 404
{
  const put = await fetch(`${base}/api/ledger/${firstLedgerId}`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ amount: 999 }),
  })
  const del = await fetch(`${base}/api/ledger/${firstLedgerId}`, { method: 'DELETE' })
  if (put.status === 405 && del.status === 405) ok('PUT / DELETE 台账条目返回 405（只增不改）')
  else bad('台账拒绝改写', `put=${put.status} del=${del.status}`)
}

// 非法入账（0 分 / 无原因）要 400
{
  const a = await fetch(`${base}/api/ledger`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ userId: ME, amount: 0, reason: '零分' }),
  })
  const b = await fetch(`${base}/api/ledger`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ userId: ME, amount: 2, reason: '   ' }),
  })
  if (a.status === 400 && b.status === 400) ok('amount=0 与空 reason 都被拒绝（400）')
  else bad('非法入账被拒绝', `a=${a.status} b=${b.status}`)
}

// 台账同样要落盘：重启后明细还在、总分不变
{
  await stopAndWait()
  start()
  if (!(await waitReady())) {
    bad('服务能重启（台账）', '重启后 8 秒内没起来')
    finish(1)
  }
  const l = await (await fetch(`${base}/api/ledger?userId=${ME}`)).json()
  if (l.total === 0 && l.entries.length === 2) ok('重启后台账仍有 2 条、总分为 0')
  else bad('重启后台账还在', `total=${l.total} entries=${l.entries.length}`)
}

// 7) 数据文件真的落到了磁盘上，而且是合法 JSON
{
  const { readFile } = await import('node:fs/promises')
  try {
    const parsed = JSON.parse(await readFile(DATA, 'utf8'))
    if (Array.isArray(parsed.activities) && parsed.activities[0].joined === 2) {
      ok('data.json 内容与服务端状态一致')
    } else {
      bad('data.json 内容一致', JSON.stringify(parsed).slice(0, 120))
    }
  } catch (err) {
    bad('data.json 可读且是合法 JSON', err.message)
  }
}

await stopAndWait()
await rm(DATA, { force: true })
await rm(`${DATA}.tmp`, { force: true })

finish(fail === 0 ? 0 : 1)
