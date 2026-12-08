// Runs every 5 minutes in GitHub Actions. Checks each component, then updates
// data/current.json (status now, notices) and data/history.json (downtime
// minutes per component per UTC day, last 90 days).
//
// What to check comes from the STATUS_SOURCES secret (JSON), so this public
// repo names no suppliers. Shape:
// {
//   "platform": [{ "id": "website", "url": "https://…", "expect": "optional text" }],
//   "probes":   { "<locationId>": ["http://…", "http://…"] },
//   "reports":  { "<locationId>": "https://…" },   answers {"up": true|false}
//   "feed":     { "url": "https://…/feed.atom", "map": { "CODE": "<locationId>" } },
//   "groups":   { "url": "https://…/status/", "map": { "Group name": "<locationId>" } }
// }
// Never log URLs or response bodies: Actions logs are public.

import fs from 'fs'

const INTERVAL_MIN = 5
const DAYS_KEPT = 90
const UA = 'bitvps-status/1.0 (+https://github.com/BitVPSLLC/status)'

const raw = process.env.STATUS_SOURCES
if (!raw) { console.error('STATUS_SOURCES is not set'); process.exit(1) }
const SRC = JSON.parse(raw)
const components = JSON.parse(fs.readFileSync('components.json', 'utf8'))
const names = Object.fromEntries([...components.locations, ...components.platform].map((c) => [c.id, c.name]))

const readJson = (f, d) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')) } catch { return d } }
const writeJsonIfChanged = (f, v) => {
  const s = JSON.stringify(v, null, 1) + '\n'
  if (readJson(f, null) && fs.readFileSync(f, 'utf8') === s) return false
  fs.writeFileSync(f, s)
  return true
}

async function get(url, { method = 'GET', timeout = 12000 } = {}) {
  try {
    const r = await fetch(url, { method, redirect: 'follow', signal: AbortSignal.timeout(timeout), headers: { 'user-agent': UA } })
    const body = method === 'HEAD' ? '' : await r.text()
    return { ok: r.ok, status: r.status, body, challenged: r.headers.get('cf-mitigated') === 'challenge' }
  } catch {
    return { ok: false, status: 0, body: '', challenged: false }
  }
}

// Two tries, 10 s apart, before a target counts as down.
async function up(url, opts = {}) {
  for (let i = 0; i < 2; i++) {
    const r = await get(url, opts)
    if (r.challenged) return null // a bot check, not an outage: unknown
    if (r.ok && (!opts.expect || r.body.includes(opts.expect))) return true
    if (i === 0) await new Promise((res) => setTimeout(res, 10000))
  }
  return false
}

const combine = (vals) => {
  const known = vals.filter((v) => v !== null && v !== undefined)
  if (!known.length) return 'unknown'
  if (known.every((v) => v === true || v === 'up')) return 'up'
  if (known.every((v) => v === false || v === 'down')) return 'down'
  return 'partial'
}

const status = {}
const tasks = []

for (const p of SRC.platform || []) {
  tasks.push(up(p.url, { expect: p.expect }).then((v) => { status[p.id] = combine([v]) }))
}
for (const [loc, urls] of Object.entries(SRC.probes || {})) {
  tasks.push(Promise.all(urls.map((u) => up(u))).then((vs) => { status[loc] = combine(vs) }))
}
// Locations that cannot be probed from here: something else watches them and
// answers up or down. No answer means unknown, not down.
for (const [loc, url] of Object.entries(SRC.reports || {})) {
  tasks.push(get(url).then((r) => {
    let v = null
    try { if (r.ok && !r.challenged) v = JSON.parse(r.body).up } catch {}
    status[loc] = combine([typeof v === 'boolean' ? v : null])
  }))
}

// Group status: read each group's name and state from the page.
if (SRC.groups) {
  tasks.push(get(SRC.groups.url).then((r) => {
    const found = {}
    if (r.ok) {
      const re = /<h2>([^<]+)<\/h2>\s*<span class="[^"]*badge is-([a-z-]+)"/g
      let m
      while ((m = re.exec(r.body))) {
        const loc = SRC.groups.map[m[1].replace(/&middot;|&#183;/g, '·').trim()]
        if (!loc) continue
        const v = m[2] === 'up' ? 'up' : m[2] === 'down' ? 'down' : 'partial'
        ;(found[loc] ||= []).push(v)
      }
    }
    for (const loc of new Set(Object.values(SRC.groups.map))) status[loc] = combine(found[loc] || [])
  }))
}

// Feed entries become neutral notices per location. They never change a
// component's colour on its own: only our checks do that.
const notices = []
if (SRC.feed) {
  tasks.push(get(SRC.feed.url).then((r) => {
    if (!r.ok) return
    const now = Date.now()
    for (const e of r.body.split('<entry>').slice(1)) {
      const title = (e.match(/<title[^>]*>([\s\S]*?)<\/title>/) || [])[1] || ''
      const term = (e.match(/<category term="([^"]+)"/) || [])[1] || ''
      const code = (term.split('-')[0] || '').toUpperCase()
      const loc = SRC.feed.map[code] || Object.entries(SRC.feed.map).find(([k]) => new RegExp(`\\b${k}\\b`, 'i').test(title))?.[1]
      if (!loc) continue
      const start = Date.parse((e.match(/Start:\s*([0-9T:+\-.Z]+)/) || [])[1] || '')
      const end = Date.parse((e.match(/Estimated end:\s*([0-9T:+\-.Z]+)/) || [])[1] || '')
      const words = [...e.matchAll(/<strong>([^<]+)<\/strong>/g)].map((m) => m[1])
      if (/resolv|complet|finish|done/i.test(words.at(-1) || '')) continue
      const maint = !Number.isNaN(end) || /maint|function test|planned|scheduled|upgrade|replac|migrat/i.test(title)
      if (Number.isNaN(start)) continue
      if (maint) {
        if (!Number.isNaN(end) && end < now) continue
        if (start > now + 7 * 864e5) continue
        notices.push({ loc, kind: 'maintenance', start: new Date(start).toISOString(), end: Number.isNaN(end) ? null : new Date(end).toISOString() })
      } else {
        if (start < now - 30 * 864e5) continue
        notices.push({ loc, kind: 'fault', start: new Date(start).toISOString(), end: null })
      }
    }
  }))
}

await Promise.all(tasks)

// If every outside check failed at once, the runner lost its network: record nothing.
const probed = Object.values(status)
if (probed.length && probed.every((s) => s === 'down' || s === 'unknown')) {
  console.log('All checks failed at once; treating this run as a runner problem. Nothing recorded.')
  process.exit(0)
}

// Merge identical notices (same location, kind, window).
const seen = new Set()
const uniq = notices.filter((n) => { const k = `${n.loc}|${n.kind}|${n.start}|${n.end}`; if (seen.has(k)) return false; seen.add(k); return true })
  .sort((a, b) => a.start.localeCompare(b.start))

const prev = readJson('data/current.json', { status: {}, since: {} })
const nowIso = new Date().toISOString()
const since = { ...(prev.since || {}) }
for (const [id, s] of Object.entries(status)) if (prev.status?.[id] !== s) since[id] = nowIso
const changed = writeJsonIfChanged('data/current.json', { status, since, notices: uniq })

const day = nowIso.slice(0, 10)
const hist = readJson('data/history.json', { start: day, days: {} })
const today = (hist.days[day] ||= {})
for (const [id, s] of Object.entries(status)) {
  if (s === 'down' || s === 'partial') {
    const d = (today[id] ||= { down: 0, partial: 0 })
    d[s] += INTERVAL_MIN
  }
}
const cutoff = new Date(Date.now() - DAYS_KEPT * 864e5).toISOString().slice(0, 10)
for (const k of Object.keys(hist.days)) if (k < cutoff) delete hist.days[k]
writeJsonIfChanged('data/history.json', hist)

for (const [id, s] of Object.entries(status)) console.log(`${(names[id] || id).padEnd(28)} ${s}`)
console.log(`${uniq.length} notice(s)${changed ? ', status changed' : ''}`)
