// 前端逻辑：只做三件事——列活动、报名、显示我的积分台账。
// 所有规则（名额、只增不改）都在服务端，这里不重复判断。

const ME = 'u1001'

const $ = (sel) => document.querySelector(sel)

function esc(s) {
  return String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]))
}

function fmtTime(iso) {
  return String(iso).replace('T', ' ').slice(0, 16)
}

async function getJSON(url) {
  const r = await fetch(url)
  return r.json()
}

function renderActivities(list) {
  $('#list').innerHTML = list.map((a) => {
    const full = a.joined >= a.capacity
    return `
      <div class="card">
        <b>${esc(a.title)}</b>
        <div class="meta">名额 ${a.joined}/${a.capacity} · ${a.points} 分</div>
        <p><button data-id="${a.id}" ${full ? 'disabled' : ''}>${full ? '已满' : '我要报名'}</button></p>
      </div>`
  }).join('')
}

function renderLedger(l) {
  $('#total').textContent = l.total
  $('#ledger').innerHTML = l.entries.slice().reverse().map((e) => `
    <tr>
      <td>${fmtTime(e.createdAt)}</td>
      <td class="num">${e.amount > 0 ? '+' : ''}${e.amount}</td>
      <td>${esc(e.reason)}</td>
    </tr>`).join('')
}

async function refresh() {
  const [list, ledger] = await Promise.all([
    getJSON('/api/activities'),
    getJSON(`/api/ledger?userId=${encodeURIComponent(ME)}`),
  ])
  renderActivities(list)
  renderLedger(ledger)
}

async function join(id) {
  const r = await fetch(`/api/activities/${id}/join`, { method: 'POST' })
  const d = await r.json()
  $('#msg').textContent = d.error ? `报名失败：${d.error}` : `报名成功，当前已报 ${d.joined} 人`
  if (!d.error) {
    const act = (await getJSON('/api/activities')).find((a) => a.id === id)
    await fetch('/api/ledger', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ userId: ME, activityId: id, amount: act.points, reason: `报名 ${act.title}` }),
    })
  }
  await refresh()
}

// 事件委托：按钮是渲染出来的，不能直接绑定
$('#list').addEventListener('click', (ev) => {
  const btn = ev.target.closest('button[data-id]')
  if (btn && !btn.disabled) join(Number(btn.dataset.id))
})

refresh().catch((err) => { $('#msg').textContent = `加载失败：${err.message}` })
