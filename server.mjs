// points-ledger：活动报名（名额不超卖）+ 只增不改的积分台账。
// 运行：node server.mjs   → http://localhost:3000
// 环境变量：PORT（默认 3000）、DATA_FILE（默认 ./data.json）

import { createServer } from 'node:http'
import { readFile, writeFile, rename } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = dirname(fileURLToPath(import.meta.url))
const PUBLIC = join(ROOT, 'public')
const DATA_FILE = process.env.DATA_FILE || join(ROOT, 'data.json')
const PORT = Number(process.env.PORT) || 3000

const SEED = [
  { id: 1, title: '周末图书馆志愿服务', capacity: 2, joined: 0, points: 3 },
  { id: 2, title: '校园文明引导岗', capacity: 3, joined: 0, points: 2 },
]

// 静态资源白名单：只要这三个文件，不做目录遍历
const STATIC = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
}

let activities = SEED
let ledger = []          // 只追加：任何一条都不改写、不删除
let nextLedgerId = 1
let saveChain = Promise.resolve()   // 串行写盘，避免两次报名同时写坏文件

async function load() {
  try {
    const parsed = JSON.parse(await readFile(DATA_FILE, 'utf8'))
    if (Array.isArray(parsed?.activities) && parsed.activities.length > 0) {
      activities = parsed.activities
      ledger = Array.isArray(parsed.ledger) ? parsed.ledger : []
      nextLedgerId = Number(parsed.nextLedgerId) || ledger.reduce((m, e) => Math.max(m, e.id), 0) + 1
      return
    }
    console.warn(`[data] ${DATA_FILE} 里的 activities 不是非空数组，改用初始数据`)
  } catch (err) {
    if (err.code !== 'ENOENT') console.warn(`[data] 读 ${DATA_FILE} 失败：${err.message}`)
  }
  await save()
}

function save() {
  // 写 .tmp 再 rename：同分区上原子，读者不会读到半个文件
  const run = saveChain.then(async () => {
    await writeFile(`${DATA_FILE}.tmp`, JSON.stringify({ activities, ledger, nextLedgerId }, null, 2), 'utf8')
    await rename(`${DATA_FILE}.tmp`, DATA_FILE)
  })
  saveChain = run.catch(() => {})   // 前一次失败不阻塞后续保存
  return run
}

const sumOf = (userId) => ledger.filter((e) => e.userId === userId).reduce((s, e) => s + e.amount, 0)
const entriesOf = (userId) => ledger.filter((e) => e.userId === userId)

async function appendEntry(entry) {
  ledger.push(entry)
  try {
    await save()
  } catch (err) {
    ledger.pop()   // 写盘失败就回滚内存，别让内存与磁盘分叉
    throw err
  }
  return entry
}

function send(res, code, body, type = 'application/json; charset=utf-8') {
  res.writeHead(code, { 'content-type': type, 'cache-control': 'no-store' })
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
  return size === 0 ? {} : JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${PORT}`)
  const parts = url.pathname.split('/').filter(Boolean)
  const isLedgerPath = parts[0] === 'api' && parts[1] === 'ledger'

  // 静态页面
  if (req.method === 'GET' && STATIC[url.pathname]) {
    const [file, type] = STATIC[url.pathname]
    try {
      return send(res, 200, await readFile(join(PUBLIC, file), 'utf8'), type)
    } catch {
      return send(res, 500, { error: '静态文件缺失' })
    }
  }

  // 活动列表
  if (req.method === 'GET' && url.pathname === '/api/activities') return send(res, 200, activities)

  // 报名：名额判断与写盘，任一步失败都不算成功
  if (req.method === 'POST' && parts[1] === 'activities' && parts[3] === 'join' && parts.length === 4) {
    const act = activities.find((a) => a.id === Number(parts[2]))
    if (!act) return send(res, 404, { error: '活动不存在' })
    if (act.joined >= act.capacity) return send(res, 409, { error: '名额已满' })

    act.joined += 1
    try {
      await save()
    } catch (err) {
      act.joined -= 1
      console.error(`[data] 保存失败：${err.message}`)
      return send(res, 500, { error: '保存失败，请稍后重试' })
    }
    return send(res, 200, { ok: true, joined: act.joined })
  }

  // 台账查询：总分是算出来的，不存字段
  if (req.method === 'GET' && url.pathname === '/api/ledger') {
    const userId = (url.searchParams.get('userId') || '').trim()
    if (!userId) return send(res, 400, { error: '缺少 userId' })
    return send(res, 200, { userId, total: sumOf(userId), entries: entriesOf(userId) })
  }

  // 入账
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
    if (activityId !== null && !activities.some((a) => a.id === activityId)) {
      return send(res, 404, { error: '活动不存在', activityId })
    }

    const entry = { id: nextLedgerId++, userId, activityId, amount, reason, refId: null, createdAt: new Date().toISOString() }
    try {
      await appendEntry(entry)
    } catch (err) {
      nextLedgerId--
      console.error(`[data] 保存失败：${err.message}`)
      return send(res, 500, { error: '保存失败，请稍后重试' })
    }
    return send(res, 201, { entry, total: sumOf(userId) })
  }

  // 冲正：不动原条目，追加一条等额负数指回它
  if (req.method === 'POST' && isLedgerPath && parts.length === 4 && parts[3] === 'reverse') {
    const targetId = Number(parts[2])
    const target = ledger.find((e) => e.id === targetId)
    if (!target) return send(res, 404, { error: '台账条目不存在', id: targetId })
    if (target.refId !== null) return send(res, 409, { error: '冲正记录不能再被冲正', id: targetId })
    const already = ledger.find((e) => e.refId === targetId)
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

  // 台账不许改也不许删
  if (isLedgerPath && ['PUT', 'PATCH', 'DELETE'].includes(req.method)) {
    return send(res, 405, { error: '台账只增不改：请用 POST /api/ledger/:id/reverse' })
  }

  send(res, 404, { error: '没有这个地址' })
})

await load()

server.listen(PORT, () => {
  console.log(`服务已启动 → http://localhost:${PORT}`)
  console.log(`数据文件：${DATA_FILE}（台账 ${ledger.length} 条）`)
  console.log('停止：Ctrl+C')
})
