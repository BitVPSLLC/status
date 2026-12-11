// Builds the static site (site/index.html, site/history.html) from
// components.json, data/current.json, data/history.json and incidents/*.md.
// Output depends only on those files and the current UTC minute, so the
// workflow can deploy only when the page actually changes.

import fs from 'fs'
import path from 'path'
import crypto from 'crypto'

const C = JSON.parse(fs.readFileSync('components.json', 'utf8'))
const readJson = (f, d) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')) } catch { return d } }
const cur = readJson('data/current.json', { status: {}, since: {}, notices: [] })
const hist = readJson('data/history.json', { start: new Date().toISOString().slice(0, 10), days: {} })
const all = C.locations
const byId = Object.fromEntries(all.map((c) => [c.id, c]))

const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
const d8 = (iso) => { const d = new Date(iso); return `${MON[d.getUTCMonth()]} ${d.getUTCDate()}, ${d.getUTCFullYear()}` }
const hm = (iso) => new Date(iso).toISOString().slice(11, 16)
const when = (iso) => `${MON[new Date(iso).getUTCMonth()]} ${new Date(iso).getUTCDate()}, ${hm(iso)} UTC`
const dur = (ms) => { const m = Math.max(1, Math.round(ms / 60000)); if (m < 60) return `${m} minute${m === 1 ? '' : 's'}`; const h = Math.floor(m / 60), r = m % 60; return `${h} hour${h === 1 ? '' : 's'}${r ? ` ${r} minute${r === 1 ? '' : 's'}` : ''}` }
const list = (xs) => xs.length <= 1 ? xs.join('') : `${xs.slice(0, -1).join(', ')} and ${xs.at(-1)}`
const now = new Date()

// ---- incidents/*.md -------------------------------------------------------
function parseIncident(file) {
  const raw = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n')
  const m = raw.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/)
  if (!m) return null
  const meta = {}
  for (const line of m[1].split('\n')) { const i = line.indexOf(':'); if (i > 0) meta[line.slice(0, i).trim()] = line.slice(i + 1).trim() }
  const updates = []
  for (const part of m[2].split(/^## /m).slice(1)) {
    const [head, ...rest] = part.split('\n')
    const [stamp, label] = head.split('·').map((s) => s.trim())
    updates.push({ at: stamp.replace(' ', 'T') + (stamp.includes('Z') ? '' : 'Z'), label: label || 'Update', text: rest.join('\n').trim() })
  }
  const inc = {
    file: path.basename(file),
    title: meta.title || 'Incident',
    affected: (meta.affected || '').split(',').map((s) => s.trim()).filter((s) => byId[s]),
    impact: ['partial', 'major', 'maintenance'].includes(meta.impact) ? meta.impact : 'partial',
    started: meta.started ? new Date(meta.started).toISOString() : null,
    resolved: meta.resolved ? new Date(meta.resolved).toISOString() : null,
    scheduledEnd: meta.scheduled_end ? new Date(meta.scheduled_end).toISOString() : null,
    updates: updates.filter((u) => !Number.isNaN(Date.parse(u.at))).sort((a, b) => b.at.localeCompare(a.at)),
  }
  if (!inc.started) return null
  inc.upcoming = new Date(inc.started) > now
  inc.open = !inc.resolved && !inc.upcoming
  return inc
}
const incidents = fs.existsSync('incidents')
  ? fs.readdirSync('incidents').filter((f) => f.endsWith('.md')).map((f) => parseIncident(path.join('incidents', f))).filter(Boolean).sort((a, b) => b.started.localeCompare(a.started))
  : []
const open = incidents.filter((i) => i.open)
const upcoming = incidents.filter((i) => i.upcoming)
const past = incidents.filter((i) => i.resolved)

// ---- status now ------------------------------------------------------------
const RANK = { unknown: 0, up: 1, maintenance: 2, partial: 3, down: 4 }
const statusOf = {}
for (const c of all) {
  let s = cur.status[c.id] || 'unknown'
  for (const i of open) if (i.affected.includes(c.id)) {
    const t = i.impact === 'major' ? 'down' : i.impact
    if (RANK[t] > RANK[s] || (s === 'unknown')) s = t
  }
  statusOf[c.id] = s
}
const LABEL = {
  up: ['Operational', '#15803d'], partial: ['Partial outage', '#b45309'], down: ['Major outage', '#b91c1c'],
  maintenance: ['Maintenance', '#1d4ed8'], unknown: ['No data yet', '#64748b'],
}

// ---- 90-day bars -------------------------------------------------------------
const COL = { ok: '#16a34a', partial: '#f59e0b', down: '#dc2626', maint: '#2563eb', none: '#e2e8f0' }
const todayKey = now.toISOString().slice(0, 10)
function bars(id) {
  const first = byId[id]?.since || hist.start
  const out = []
  let tracked = 0, lost = 0
  for (let i = 89; i >= 0; i--) {
    const key = new Date(now.getTime() - i * 864e5).toISOString().slice(0, 10)
    const label = d8(key + 'T12:00:00Z').replace(/, \d{4}$/, '')
    if (key < first) { out.push({ c: COL.none, t: `${label}: no data yet` }); continue }
    const d = hist.days[key]?.[id] || { down: 0, partial: 0 }
    if (d.nodata) { out.push({ c: COL.none, t: `${label}: no record` }); continue }
    const reported = hist.checks_start && key < hist.checks_start ? ' (data centre reports)' : ''
    const mins = key === todayKey ? now.getUTCHours() * 60 + now.getUTCMinutes() : 1440
    tracked += mins
    lost += d.down + d.partial / 2
    const maint = incidents.some((x) => x.impact === 'maintenance' && x.affected.includes(id) && x.started.slice(0, 10) <= key && (x.resolved || x.scheduledEnd || x.started).slice(0, 10) >= key)
    if (d.down >= 30) out.push({ c: COL.down, t: `${label}: ${d.down} min down${reported}` })
    else if (d.down || d.partial) out.push({ c: COL.partial, t: `${label}: ${d.down ? `${d.down} min down` : ''}${d.down && d.partial ? ', ' : ''}${d.partial ? `${d.partial} min partial outage` : ''}${reported}` })
    else if (maint) out.push({ c: COL.maint, t: `${label}: planned maintenance` })
    else out.push({ c: COL.ok, t: `${label}: no problems${reported}` })
  }
  const uptime = tracked ? (100 * (1 - lost / tracked)) : null
  return { bars: out, uptime: uptime === null ? 'No data yet' : `${uptime >= 99.9995 ? '100.000' : uptime.toFixed(3)}% uptime` }
}

// ---- banner ------------------------------------------------------------------
const worst = all.reduce((w, c) => (RANK[statusOf[c.id]] > RANK[w] ? statusOf[c.id] : w), 'unknown')
const namesWith = (s) => all.filter((c) => statusOf[c.id] === s).map((c) => c.name)
let banner
if (worst === 'down') banner = { bg: '#dc2626', fg: '#ffffff', sub: '#fef2f2', title: 'Major outage', text: `${list(namesWith('down'))}: servers can't be reached${namesWith('partial').length ? `. Some problems in ${list(namesWith('partial'))}` : ''}`, icon: 'warn' }
else if (worst === 'partial') banner = { bg: '#f59e0b', fg: '#1c1917', sub: '#1c1917', title: 'Partial outage', text: `Some servers in ${list(namesWith('partial'))} can't be reached`, icon: 'warn' }
else if (worst === 'maintenance') banner = { bg: '#2563eb', fg: '#ffffff', sub: '#eff6ff', title: 'Maintenance in progress', text: `Planned work in ${list(namesWith('maintenance'))}`, icon: 'tool' }
else if (worst === 'up') banner = { bg: '#16a34a', fg: '#ffffff', sub: '#f0fdf4', title: 'All systems operational', text: 'Checked every 5 minutes from outside our network', icon: 'ok' }
else banner = { bg: '#64748b', fg: '#ffffff', sub: '#f8fafc', title: 'Collecting data', text: 'The first checks are running', icon: 'ok' }
const ICON = {
  ok: `<circle cx="12" cy="12" r="10"></circle><path d="M7.5 12.5l3 3 6-6.5"></path>`,
  warn: `<path d="M12 3l10 18H2L12 3z"></path><path d="M12 10v5"></path><path d="M12 18h.01"></path>`,
  tool: `<circle cx="12" cy="12" r="10"></circle><path d="M12 7v5l3 2"></path>`,
}

// ---- HTML pieces ---------------------------------------------------------------
const row = (c) => {
  const b = bars(c.id), [label, color] = LABEL[statusOf[c.id]]
  return `<div class="row">
  <div class="row-head"><div class="row-name"><span class="name">${esc(c.name)}</span><span class="sub">${esc(c.sub)}</span></div><span class="state" style="color:${color}">${label}</span></div>
  <div class="bars">${b.bars.map((x) => `<span title="${esc(x.t)}" style="background:${x.c}"></span>`).join('')}</div>
  <div class="row-foot"><span>90 days ago</span><span class="mono">${esc(b.uptime)}</span><span>Today</span></div>
</div>`
}
const notices = (cur.notices || []).map((n) => {
  const loc = byId[n.loc]?.name || n.loc
  if (n.kind === 'maintenance') return `Planned data centre maintenance in ${esc(loc)}: ${esc(n.end ? when(n.start).replace(" UTC", "") + " to " + hm(n.end) + " UTC" : when(n.start))}. Most servers are not affected.`
  const fine = statusOf[n.loc] === 'up'
  return `A data centre in ${esc(loc)} has reported a fault since ${esc(when(n.start))}.${fine ? ' Our own checks show no impact so far.' : ''}`
})
const updatesHtml = (i) => i.updates.map((u) => `<li><span class="u-label">${esc(u.label)} · ${esc(when(u.at))}</span><span class="u-text">${esc(u.text)}</span></li>`).join('')
const incidentCard = (i) => {
  const color = i.impact === 'maintenance' ? '#1d4ed8' : i.impact === 'major' ? '#b91c1c' : '#b45309'
  const result = i.resolved ? (i.impact === 'maintenance' ? `Completed in ${dur(Date.parse(i.resolved) - Date.parse(i.started))}` : `Resolved after ${dur(Date.parse(i.resolved) - Date.parse(i.started))}`) : ''
  const last = i.updates[0]
  return `<article class="card"><div class="card-head"><h3 style="color:${color}">${esc(i.title)}</h3><span class="mono muted">${esc(d8(i.started))}</span></div>${last ? `<p>${esc(last.text)}</p>` : ''}${result ? `<span class="ok-text">${esc(result)}</span>` : ''}</article>`
}
const openHtml = open.map((i) => `<section class="live">
  <div class="live-head"><h2>${esc(i.title)}</h2><span class="muted">Started ${esc(when(i.started))}</span></div>
  ${i.affected.length ? `<p class="muted">Affects: ${esc(list(i.affected.map((a) => byId[a].name)))}</p>` : ''}
  <ol class="timeline">${updatesHtml(i)}</ol>
</section>`).join('')
const upcomingHtml = upcoming.length ? `<section class="block"><h2>Upcoming maintenance</h2>${upcoming.map((i) => `<article class="card"><div class="card-head"><h3 style="color:#1d4ed8">${esc(i.title)}</h3><span class="mono muted">${esc(when(i.started))}${i.scheduledEnd ? ` to ${esc(hm(i.scheduledEnd))} UTC` : ''}</span></div>${i.updates[0] ? `<p>${esc(i.updates[0].text)}</p>` : ''}</article>`).join('')}</section>` : ''

const CSS = `body{margin:0;background:#f8fafc;font-family:Roboto,system-ui,sans-serif;color:#0f172a}
a{color:#2563eb}a:hover{color:#1d4ed8}
.wrap{max-width:960px;margin:0 auto;padding:0 24px}
header.top{background:#fff;border-bottom:1px solid #e2e8f0}
header.top .wrap{padding:16px 24px;display:flex;flex-wrap:wrap;gap:16px;align-items:center;justify-content:space-between}
.brand{font-family:'JetBrains Mono',monospace;font-weight:700;font-size:22px;color:#0f172a;text-decoration:none}
.brand-sub{font-size:16px;color:#475569;margin-left:12px}
main.wrap{display:flex;flex-direction:column;gap:40px;padding-top:40px;padding-bottom:64px}
.banner{border-radius:12px;padding:28px 32px;display:flex;flex-wrap:wrap;gap:20px;align-items:center;justify-content:space-between}
.banner h1{margin:0;font-size:26px}.banner p{margin:4px 0 0;font-size:15px}
.banner .b-left{display:flex;gap:16px;align-items:center}
.live{background:#fffbeb;border:1px solid #fcd34d;border-radius:12px;padding:24px 32px;display:flex;flex-direction:column;gap:14px}
.live-head{display:flex;flex-wrap:wrap;gap:12px;justify-content:space-between;align-items:baseline}
.live h2{margin:0;font-size:18px}
.timeline{margin:0;list-style:none;display:flex;flex-direction:column;gap:14px;border-left:2px solid #fcd34d;padding-left:20px}
.timeline li{display:flex;flex-direction:column;gap:2px}
.u-label{font-size:13px;font-weight:700;color:#b45309}.u-text{font-size:15px;color:#334155;white-space:pre-line}
.block{display:flex;flex-direction:column;gap:12px}
.block>h2,.block-head h2{margin:0;font-size:20px}
.block-head{display:flex;justify-content:space-between;align-items:baseline;flex-wrap:wrap;gap:8px}
.panel{background:#fff;border:1px solid #e2e8f0;border-radius:12px;overflow:hidden}
.row{padding:20px 24px;border-bottom:1px solid #e2e8f0;display:flex;flex-direction:column;gap:10px}
.row:last-child{border-bottom:0}
.row-head{display:flex;justify-content:space-between;align-items:baseline;gap:12px;flex-wrap:wrap}
.row-name{display:flex;gap:10px;align-items:baseline;flex-wrap:wrap}
.name{font-weight:500;font-size:16px}.sub{font-size:13px;color:#64748b}
.state{font-size:14px;font-weight:500}
.bars{display:flex;gap:2px;height:32px}.bars span{flex:1 1 0;min-width:1px;border-radius:2px}
.row-foot{display:flex;justify-content:space-between;font-size:12px;color:#64748b}
.mono{font-family:'JetBrains Mono',monospace}.muted{color:#64748b;font-size:13px}
.legend{display:flex;flex-wrap:wrap;gap:20px;font-size:13px;color:#475569}
.legend span{display:flex;gap:6px;align-items:center}.legend i{width:12px;height:12px;border-radius:2px;display:inline-block}
.notice{background:#fff;border:1px solid #e2e8f0;border-radius:12px;padding:16px 24px;font-size:15px;color:#334155}
.card{background:#fff;border:1px solid #e2e8f0;border-radius:12px;padding:20px 24px;display:flex;flex-direction:column;gap:6px}
.card-head{display:flex;justify-content:space-between;gap:12px;flex-wrap:wrap;align-items:baseline}
.card h3{margin:0;font-size:16px;font-weight:500}.card p{margin:0;font-size:15px;line-height:1.5;color:#475569}
.ok-text{font-size:13px;color:#15803d;font-weight:500}
footer{border-top:1px solid #e2e8f0;background:#fff}
footer .wrap{padding:24px;display:flex;flex-wrap:wrap;gap:16px;justify-content:space-between;font-size:13px;color:#64748b}`

const page = (title, body) => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
<meta name="description" content="Live status of BitVPS servers, locations and services.">
<link rel="preconnect" href="https://fonts.googleapis.com">
<link href="https://fonts.googleapis.com/css2?family=JetBrains+Mono:wght@500;700&amp;family=Roboto:wght@400;500;700&amp;display=swap" rel="stylesheet">
<link rel="alternate" type="application/json" href="status.json">
<style>${CSS}</style>
</head>
<body>
<header class="top"><div class="wrap"><div><a class="brand" href="index.html">bitvps</a><span class="brand-sub">Status</span></div><a href="https://bitvps.com/my-servers">Control panel</a></div></header>
<main class="wrap">
${body}
</main>
<footer><div class="wrap"><span>All times UTC. This page is hosted separately from our servers, so it stays up when they don't.</span><a href="https://bitvps.com">bitvps.com</a></div></footer>
</body>
</html>
`

const legend = `<div class="legend"><span><i style="background:${COL.ok}"></i>No problems</span><span><i style="background:${COL.partial}"></i>Partial outage</span><span><i style="background:${COL.down}"></i>Major outage</span><span><i style="background:${COL.maint}"></i>Planned maintenance</span><span><i style="background:${COL.none}"></i>No data</span></div>`
const recent = past.filter((i) => Date.parse(i.started) > now - 90 * 864e5).slice(0, 5)

const index = page(worst === 'up' ? 'BitVPS status' : `BitVPS status: ${banner.title.toLowerCase()}`, `
<section class="banner" style="background:${banner.bg};color:${banner.fg}">
  <div class="b-left"><svg width="40" height="40" viewBox="0 0 24 24" fill="none" stroke="${banner.fg}" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICON[banner.icon]}</svg>
  <div><h1>${esc(banner.title)}</h1><p style="color:${banner.sub}">${esc(banner.text)}</p></div></div>
</section>
${openHtml}
${notices.length ? `<section class="block"><h2>Notices</h2>${notices.map((n) => `<div class="notice">${n}</div>`).join('')}</section>` : ''}
${upcomingHtml}
<section class="block"><div class="block-head"><h2>Server locations</h2><span class="muted">Uptime over the last 90 days</span></div>
<div class="panel">${C.locations.map(row).join('')}</div>${legend}
<p class="muted" style="margin:0">Uptime counts time a location was down; partial outages count as half.${hist.checks_start ? ` Our own checks started on ${esc(d8(hist.checks_start + 'T12:00:00Z'))}. Earlier days come from the incident reports our data centres published, and grey days are ones with no report available or before we offered the location.` : ''}</p></section>
<section class="block"><h2>Past incidents</h2>${recent.length ? recent.map(incidentCard).join('') : '<p class="muted" style="margin:0">No incidents in the last 90 days.</p>'}
<a href="history.html" style="font-size:14px">Full incident history</a></section>`)

const history = page('BitVPS status: incident history', `
<section class="block"><h2>Incident history</h2>${past.length ? past.map(incidentCard).join('') : '<p class="muted" style="margin:0">No incidents yet.</p>'}
<a href="index.html" style="font-size:14px">Back to current status</a></section>`)

const json = JSON.stringify({
  status: worst === 'up' ? 'operational' : worst,
  components: Object.fromEntries(all.map((c) => [c.id, { name: c.name, status: statusOf[c.id] }])),
  incidents: open.map((i) => ({ title: i.title, impact: i.impact, affected: i.affected, started: i.started })),
}, null, 1)

fs.rmSync('site', { recursive: true, force: true })
fs.mkdirSync('site')
fs.writeFileSync('site/index.html', index)
fs.writeFileSync('site/history.html', history)
fs.writeFileSync('site/status.json', json + '\n')
if (fs.existsSync('CNAME')) fs.copyFileSync('CNAME', 'site/CNAME')

const hash = crypto.createHash('sha256')
for (const f of ['index.html', 'history.html', 'status.json']) hash.update(fs.readFileSync(path.join('site', f)))
fs.writeFileSync('site/.hash', hash.digest('hex'))
console.log(`Built site: ${worst}, ${open.length} open incident(s), ${notices.length} notice(s)`)
