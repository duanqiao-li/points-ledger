// 第 4 课：把积分做成「只增不改 + 冲正」的台账（data.json 里多一个 ledger 数组）。
// 运行：node server.mjs      然后浏览器打开 http://localhost:3000
// 想换数据文件：DATA_FILE=D:\tmp\my.json node server.mjs

import { createServer } from 'node:http'
import { readFile, writeFile, rename } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = dirname(fileURLToPath(import.meta.url))
const DATA_FILE = process.env.DATA_FILE || join(ROOT, 'data.json')

// 第一次运行时用的初始数据（之后以 data.json 为准）
const SEED = [
  { id: 1, title: '周末图书馆志愿服务', capacity: 2, joined: 0, points: 3 },
  { id: 2, title: '校园文明引导岗', capacity: 3, joined: 0, points: 2 },
]

let activities = SEED
let ledger = []            // 积分台账：只有「追加」，任何一条都不能被改写或删除
let nextLedgerId = 1
let saveChain = Promise.resolve()   // 写盘排队，避免两次报名同时写坏文件

const PORT = Number(process.env.PORT) || 3000

// ---------- 读写盘 ----------

async function load() {
  try {
    const raw = await readFile(DATA_FILE, 'utf8')
    const parsed = JSON.parse(raw)
    if (Array.isArray(parsed?.activities) && parsed.activities.length > 0) {
      activities = parsed.activities
      ledger = Array.isArray(parsed.ledger) ? parsed.ledger : []
      nextLedgerId = Number(parsed.nextLedgerId) || (ledger.reduce((m, e) => Math.max(m, e.id), 0) + 1)
      return
    }
    console.warn(`[data] ${DATA_FILE} 里的 activities 不是非空数组，改用初始数据`)
  } catch (err) {
    if (err.code !== 'ENOENT') {
      console.warn(`[data] 读 ${DATA_FILE} 失败，改用初始数据：${err.message}`)
    }
  }
  await save()   // 首次运行：把初始数据落盘，下次启动才有东西可读
}

function save() {
  // 原子写：先写 data.json.tmp，再 rename 覆盖。
  // rename 在同一分区上是原子的 —— 别人要么看到旧文件，要么看到新文件，不会读到写了一半的 JSON。
  const run = saveChain.then(async () => {
    const tmp = `${DATA_FILE}.tmp`
    const body = JSON.stringify({ activities, ledger, nextLedgerId }, null, 2)
    await writeFile(tmp, body, 'utf8')
    await rename(tmp, DATA_FILE)
  })
  saveChain = run.catch(() => {})   // 让后续保存不被前一次的失败卡住
  return run
}

// ---------- 台账：只增不改 ----------

function sumOf(userId) {
  // 当前积分 = 该用户所有 amount 相加；不存在「总分」字段，所以永远和明细一致
  return ledger.filter(e => e.userId === userId).reduce((s, e) => s + e.amount, 0)
}

function entriesOf(userId) {
  return ledger.filter(e => e.userId === userId)
}

// 落盘成功后统一在这里追加（先算好候选条目，失败就不进内存）
async function appendEntry(entry) {
  ledger.push(entry)
  try {
    await save()
  } catch (err) {
    ledger.pop()   // 写盘失败就回滚内存，不能让内存与磁盘对不上
    throw err
  }
  return entry
}

// ---------- HTTP ----------

function send(res, code, body, type = 'application/json; charset=utf-8') {
  res.writeHead(code, { 'content-type': type })
  res.end(typeof body === 'string' ? body : JSON.stringify(body))
}

async function readJson(req, limit = 64 * 1024) {
  let size = 0
  const chunks = []
  for await (const chunk of req) {
    size += chunk.length
    if (size > limit) throw new Error('请求体过大')
    chunks.push(chunk)
  }
  if (size === 0) return {}
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

const page = `<!doctype html>
<meta charset="utf-8">
<title>活动积分台账 · 第 4 课</title>
<style>
  body{font:15px/1.7 system-ui,"Microsoft YaHei";max-width:720px;margin:40px auto;padding:0 16px;color:#222}
  h1{font-size:20px} h2{font-size:16px;margin-top:28px}
  .card{border:1px solid #e3e3e3;border-radius:10px;padding:14px 16px;margin:12px 0}
  .meta{color:#777;font-size:13px}
  .total{font-size:26px;font-weight:700;color:#c81e3a}
  button{padding:6px 14px;border:1px solid #c81e3a;color:#c81e3a;background:#fff;border-radius:6px;cursor:pointer}
  button:disabled{opacity:.4;cursor:not-allowed}
  #msg{margin-top:16px;color:#c81e3a}
  table{width:100%;border-collapse:collapse;font-size:13px}
  td,th{border-bottom:1px solid #eee;padding:6px 4px;text-align:left}
  td.num{text-align:right;width:72px;font-variant-numeric:tabular-nums}
</style>
<h1>活动积分台账（第 4 课 · 只增不改 + 冲正）</h1>
<p class="meta">报名人数与积分都落在 data.json；积分只能追加，记错用「冲正」加一条负数，历史不许改。</p>
<div id="list"></div>
<div id="msg"></div>
<h2>我的积分</h2>
<div class="card"><span id="total" class="total">0</span> 分 <span class="meta">（下面每条都能溯源）</span></div>
<table><thead><tr><th>时间</th><th>变动</th><th>原因</th></tr></thead><tbody id="ledger"></tbody></table>
<script>
const ME = 'u1001'
async function load(){
  const list = await (await fetch('/api/activities')).json()
  document.querySelector('#list').innerHTML = list.map(a => \`
    <div class="card">
      <b>\${a.title}</b>
      <div class="meta">名额 \${a.joined}/\${a.capacity} · \${a.points} 分</div>
      <p><button \${a.joined>=a.capacity?'disabled':''} onclick="join(\${a.id})">
        \${a.joined>=a.capacity?'已满':'我要报名'}</button></p>
    </div>\`).join('')
  const l = await (await fetch('/api/ledger?userId=' + ME)).json()
  document.querySelector('#total').textContent = l.total
  document.querySelector('#ledger').innerHTML = l.entries.slice().reverse().map(e => \`
    <tr><td>\${e.createdAt.replace('T',' ').slice(0,16)}</td>
        <td class="num">\${e.amount > 0 ? '+' : ''}\${e.amount}</td>
        <td>\${e.reason}</td></tr>\`).join('')
}
async function join(id){
  const r = await fetch('/api/activities/' + id + '/join', { method: 'POST' })
  const d = await r.json()
  document.querySelector('#msg').textContent = d.error ? '失败：' + d.error : '报名成功，当前已报 ' + d.joined + ' 人'
  if (!d.error) {
    const act = (await (await fetch('/api/activities')).json()).find(a => a.id === id)
    await fetch('/api/ledger', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ userId: ME, activityId: id, amount: act.points, reason: '报名 ' + act.title }),
    })
  }
  load()
}
load()
</script>`

const server = createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${PORT}`)
  const parts = url.pathname.split('/').filter(Boolean)   // ['api','activities','1','join']

  // 1) 首页
  if (req.method === 'GET' && url.pathname === '/') return send(res, 200, page, 'text/html; charset=utf-8')

  // 2) 查全部活动
  if (req.method === 'GET' && url.pathname === '/api/activities') return send(res, 200, activities)

  // 3) 报名：名额判断 + 落盘，任何一步失败都不算成功
  if (req.method === 'POST' && parts.length === 4 && parts[3] === 'join') {
    const act = activities.find(a => a.id === Number(parts[2]))
    if (!act) return send(res, 404, { error: '活动不存在' })
    if (act.joined >= act.capacity) return send(res, 409, { error: '名额已满' })

    act.joined += 1
    try {
      await save()
    } catch (err) {
      act.joined -= 1   // 写盘失败就回滚，不能让内存和磁盘对不上
      console.error(`[data] 保存失败：${err.message}`)
      return send(res, 500, { error: '保存失败，请稍后重试' })
    }
    return send(res, 200, { ok: true, joined: act.joined })
  }

  // 4) 查某人的积分明细与总分
  if (req.method === 'GET' && url.pathname === '/api/ledger') {
    const userId = (url.searchParams.get('userId') || '').trim()
    if (!userId) return send(res, 400, { error: '缺少 userId' })
    return send(res, 200, { userId, total: sumOf(userId), entries: entriesOf(userId) })
  }

  // 5) 入账：新增一条，永远不覆盖历史
  if (req.method === 'POST' && url.pathname === '/api/ledger') {
    let body
    try {
      body = await readJson(req)
    } catch (err) {
      return send(res, 400, { error: `请求体不是合法 JSON：${err.message}` })
    }
    const userId = String(body.userId ?? '').trim()
    const amount = Number(body.amount)
    const reason = String(body.reason ?? '').trim()
    if (!userId) return send(res, 400, { error: '缺少 userId' })
    if (!Number.isInteger(amount) || amount === 0) return send(res, 400, { error: 'amount 必须是非 0 整数' })
    if (!reason) return send(res, 400, { error: '缺少 reason（要对得起来源）' })

    const activityId = body.activityId == null ? null : Number(body.activityId)
    if (activityId !== null && !activities.some(a => a.id === activityId)) {
      return send(res, 404, { error: '活动不存在', activityId })
    }

    const entry = {
      id: nextLedgerId++,
      userId,
      activityId,
      amount,
      reason,
      refId: null,
      createdAt: new Date().toISOString(),
    }
    try {
      await appendEntry(entry)
    } catch (err) {
      nextLedgerId--
      console.error(`[data] 保存失败：${err.message}`)
      return send(res, 500, { error: '保存失败，请稍后重试' })
    }
    return send(res, 201, { entry, total: sumOf(userId) })
  }

  // 6) 冲正：不修改原条目，而是追加一条等额负数并指向它
  if (req.method === 'POST' && parts.length === 4 && parts[1] === 'ledger' && parts[3] === 'reverse') {
    const targetId = Number(parts[2])
    const target = ledger.find(e => e.id === targetId)
    if (!target) return send(res, 404, { error: '台账条目不存在', id: targetId })
    if (target.refId !== null) return send(res, 409, { error: '冲正记录不能再被冲正', id: targetId })
    const already = ledger.find(e => e.refId === targetId)
    if (already) return send(res, 409, { error: '这条已经被冲正过', id: targetId, reversedBy: already.id })

    const entry = {
      id: nextLedgerId++,
      userId: target.userId,
      activityId: target.activityId,
      amount: -target.amount,
      reason: `冲正 #${targetId}`,
      refId: targetId,
      createdAt: new Date().toISOString(),
    }
    try {
      await appendEntry(entry)
    } catch (err) {
      nextLedgerId--
      console.error(`[data] 保存失败：${err.message}`)
      return send(res, 500, { error: '保存失败，请稍后重试' })
    }
    return send(res, 201, { entry, total: sumOf(target.userId) })
  }

  // 7) 台账不允许改也不允许删 —— 这几个方法必须明确拒绝，而不是落到 404
  if (['PUT', 'PATCH', 'DELETE'].includes(req.method) && parts[1] === 'ledger') {
    return send(res, 405, { error: '台账只增不改：请用冲正接口 POST /api/ledger/:id/reverse' })
  }

  send(res, 404, { error: '没有这个地址' })
})

await load()

server.listen(PORT, () => {
  console.log(`服务已启动 → 浏览器打开 http://localhost:${PORT}`)
  console.log(`数据文件：${DATA_FILE}`)
  console.log(`台账条目：${ledger.length} 条`)
  console.log('停止：在这个窗口按 Ctrl+C')
})
