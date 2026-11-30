// Queries private, cookie-free analytics and signal totals from D1 via Wrangler.
// Usage: `mise run stats` (remote) or `mise run stats -- --local --days=7`
import { execFileSync } from 'node:child_process'
import { WORKSPACE } from './lib.mjs'

const args = process.argv.slice(2)
const local = args.includes('--local')
const daysArg = args.find((a) => a.startsWith('--days='))
const days = Math.max(1, Math.min(365, Number(daysArg?.slice(7) ?? 30) || 30))
const cutoff = new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10)

function d1Query(sql) {
  const out = execFileSync(
    'pnpm',
    [
      'wrangler',
      'd1',
      'execute',
      'tomszir-site',
      local ? '--local' : '--remote',
      '--json',
      '--command',
      sql,
    ],
    { cwd: WORKSPACE, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  )
  const parsed = JSON.parse(out)
  return parsed[0]?.results ?? []
}

const sql = `
SELECT path,
       SUM(CASE WHEN event = 'view' THEN count ELSE 0 END) AS views,
       SUM(CASE WHEN event = 'read' THEN count ELSE 0 END) AS reads,
       SUM(CASE WHEN event = 'try' THEN count ELSE 0 END) AS tries,
       SUM(CASE WHEN event = 'install' THEN count ELSE 0 END) AS installs
  FROM daily_events
 WHERE day >= '${cutoff}'
 GROUP BY path
 ORDER BY views DESC, reads DESC
 LIMIT 25;
`

const sourcesSql = `
SELECT kind, value, SUM(count) AS hits
  FROM daily_sources
 WHERE day >= '${cutoff}'
 GROUP BY kind, value
 ORDER BY kind ASC, hits DESC;
`

const signalsSql = `
SELECT post_slug,
       SUM(CASE WHEN section_slug = '' THEN count ELSE 0 END) AS signals,
       MAX(distance_km) AS max_km
  FROM signals
 GROUP BY post_slug
 ORDER BY signals DESC;
`

const pages = d1Query(sql)
const sources = d1Query(sourcesSql)
const signals = d1Query(signalsSql)
const sigByPost = new Map(signals.map((r) => [`/${r.post_slug}`, r]))

console.log(
  `\ntomszir.com · last ${days}d (${local ? 'local D1' : 'remote D1'}, since ${cutoff})\n`,
)

if (pages.length === 0) {
  console.log('No events recorded yet.')
} else {
  const pad = (val, n, right = false) =>
    right ? String(val).padStart(n, ' ') : String(val).padEnd(n, ' ')
  console.log(
    `${pad('PATH', 36)} ${pad('VIEWS', 7, true)} ${pad('READS', 7, true)} ${pad('READ%', 6, true)} ${pad('TRY/DL', 7, true)} ${pad('SIGNALS', 8, true)}`,
  )
  console.log('-'.repeat(76))
  for (const row of pages) {
    const views = Number(row.views ?? 0)
    const reads = Number(row.reads ?? 0)
    const actions = Number(row.tries ?? 0) + Number(row.installs ?? 0)
    const pct =
      views > 0 && reads > 0 ? `${Math.min(100, Math.round((reads / views) * 100))}%` : '—'
    const sig = sigByPost.get(row.path)
    const sigCount = sig ? Number(sig.signals ?? 0) : 0
    console.log(
      `${pad(row.path.slice(0, 36), 36)} ${pad(views, 7, true)} ${pad(reads, 7, true)} ${pad(pct, 6, true)} ${pad(actions || '—', 7, true)} ${pad(sigCount || '—', 8, true)}`,
    )
  }
}

for (const kind of ['referrer', 'country', 'device']) {
  const rows = sources.filter((s) => s.kind === kind).slice(0, 8)
  if (rows.length === 0) continue
  const summary = rows.map((r) => `${r.value} (${r.hits})`).join(' · ')
  console.log(`\n${kind[0].toUpperCase()}${kind.slice(1)}: ${summary}`)
}
console.log('')
