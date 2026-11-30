// CLI moderation helper for field notes in D1.
// Usage:
//   mise run mod                    # list pending + recent notes (remote)
//   mise run mod -- --local         # list against local D1
//   mise run mod -- approve 12      # approve note #12
//   mise run mod -- hold 12         # move note #12 to pending
//   mise run mod -- delete 12       # delete note #12
import { execFileSync } from 'node:child_process'
import { WORKSPACE } from './lib.mjs'

const rawArgs = process.argv.slice(2)
const local = rawArgs.includes('--local')
const positional = rawArgs.filter((a) => !a.startsWith('--'))
const [action, idRaw] = positional

function d1(sql) {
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
  return JSON.parse(out)[0]?.results ?? []
}

if (!action || action === 'list') {
  const rows = d1(
    `SELECT id, parent_id, status, post_slug, section_title, author_name, github_login, mod_reason, body, created_at
       FROM notes
      ORDER BY CASE status WHEN 'pending' THEN 0 WHEN 'approved' THEN 1 ELSE 2 END, created_at DESC
      LIMIT 25;`,
  )
  if (rows.length === 0) {
    console.log('No field notes in D1.')
    process.exit(0)
  }
  for (const r of rows) {
    const date = new Date(Number(r.created_at) * 1000).toISOString().slice(0, 16).replace('T', ' ')
    const gh = r.github_login ? ` (@${r.github_login})` : ''
    const sec = r.section_title ? ` # ${r.section_title}` : ''
    const rep = r.parent_id ? ` [reply -> #${r.parent_id}]` : ''
    console.log(
      `#${r.id}${rep} [${r.status}] ${r.post_slug}${sec} — ${r.author_name}${gh} · ${date} (${r.mod_reason || '—'})`,
    )
    console.log(`  ${String(r.body).replaceAll('\n', '\n  ')}\n`)
  }
  process.exit(0)
}

const id = Number(idRaw)
if (!Number.isInteger(id) || id <= 0) {
  console.error('Usage: mise run mod -- [list | approve <id> | hold <id> | delete <id>] [--local]')
  process.exit(1)
}

if (action === 'delete') {
  d1(
    `WITH RECURSIVE tree(id) AS (SELECT ${id} UNION ALL SELECT n.id FROM notes n JOIN tree t ON n.parent_id = t.id) DELETE FROM notes WHERE id IN (SELECT id FROM tree);`,
  )
  console.log(`Deleted note #${id}.`)
} else if (action === 'approve' || action === 'hold') {
  const status = action === 'approve' ? 'approved' : 'pending'
  d1(`UPDATE notes SET status = '${status}', mod_reason = 'cli:${action}' WHERE id = ${id};`)
  console.log(`Updated note #${id} -> ${status}.`)
} else {
  console.error(`Unknown action "${action}". Expected list, approve, hold, or delete.`)
  process.exit(1)
}
