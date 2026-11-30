import { handleAnalyticsEvent } from './analytics'
import {
  distanceFromRigaKm,
  hmacHex,
  issueChallenge,
  publicUrl,
  verifyChallenge,
  verifyProofOfWork,
} from './crypto'
import {
  clearGitHubVerify,
  finishGitHubVerify,
  readVerifiedGitHub,
  readVerifiedGitHubProfile,
  startGitHubVerify,
} from './github'
import { moderateNote } from './moderate'
import { ensureSchema } from './schema'
import {
  ensureTelegramWebhook,
  handleSignedModPage,
  handleTelegramWebhook,
  sendTelegramAlert,
} from './telegram'
import type { CfRequest, D1Database, Env, ExecutionContext } from './types'

const POST_SLUG_RE = /^(writing|building)\/[a-z0-9-]+$/
const SECTION_SLUG_RE = /^[a-z0-9-]{0,80}$/
const DEV_FALLBACK_SECRET = 'local-dev-only-secret-change-in-production'

function json(data: unknown, status = 200, extraHeaders?: Record<string, string>): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'private, no-store',
      ...extraHeaders,
    },
  })
}

function secretOf(env: Env, url: URL): string | null {
  if (env.HMAC_SECRET) return env.HMAC_SECRET
  // Plain `http:` only occurs under local `wrangler dev`; production is strictly HTTPS + HSTS.
  if (url.protocol === 'http:') return DEV_FALLBACK_SECRET
  return null
}

function sameOrigin(request: Request, url: URL): boolean {
  const rawOrigin = new URL(request.url).origin
  const origin = request.headers.get('origin')
  if (origin && origin !== 'null') {
    if (origin === url.origin || origin === rawOrigin) return true
    if (url.protocol === 'http:' && /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) {
      return true
    }
    return false
  }
  const secSite = request.headers.get('sec-fetch-site')
  return secSite === 'same-origin'
}

async function voterHashes(
  request: Request,
  secret: string,
): Promise<{ voterHash: string; ipHash: string }> {
  const ip =
    request.headers.get('cf-connecting-ip') ??
    request.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ??
    '127.0.0.1'
  const day = new Date().toISOString().slice(0, 10)
  const [voterHash, ipHash] = await Promise.all([
    hmacHex(secret, `voter:${ip}`),
    hmacHex(secret, `ip:${day}:${ip}`),
  ])
  return { voterHash: voterHash.slice(0, 32), ipHash: ipHash.slice(0, 32) }
}

/** Sliding fixed-window rate limiter in D1, paired with optional native Cloudflare `RateLimit` bindings. */
async function checkRateLimit(
  db: D1Database,
  bucket: string,
  maxHits: number,
  windowSec: number,
): Promise<{ allowed: true } | { allowed: false; retryAfter: number }> {
  const now = Math.floor(Date.now() / 1000)
  const row = await db
    .prepare('SELECT hits, reset_at FROM rate_limits WHERE bucket = ?')
    .bind(bucket)
    .first<{ hits: number; reset_at: number }>()

  if (!row || row.reset_at <= now) {
    await db
      .prepare(
        `INSERT INTO rate_limits (bucket, hits, reset_at) VALUES (?, 1, ?)
         ON CONFLICT (bucket) DO UPDATE SET hits = 1, reset_at = excluded.reset_at`,
      )
      .bind(bucket, now + windowSec)
      .run()
    // Opportunistically prune expired buckets ~2% of the time.
    if (Math.random() < 0.02) {
      await db.prepare('DELETE FROM rate_limits WHERE reset_at < ?').bind(now).run()
    }
    return { allowed: true }
  }

  if (row.hits >= maxHits) {
    return { allowed: false, retryAfter: Math.max(1, row.reset_at - now) }
  }
  await db.prepare('UPDATE rate_limits SET hits = hits + 1 WHERE bucket = ?').bind(bucket).run()
  return { allowed: true }
}

function cleanLine(raw: unknown, maxLen: number): string {
  if (typeof raw !== 'string') return ''
  return raw
    .replace(/\p{Cc}/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen)
}

function cleanBody(raw: unknown): string {
  if (typeof raw !== 'string') return ''
  let stripped = ''
  for (const ch of raw.replace(/\r\n?/g, '\n')) {
    const code = ch.charCodeAt(0)
    if (ch === '\n' || ch === '\t' || (code >= 32 && code !== 127)) {
      stripped += ch
    }
  }
  return stripped
    .replace(/\n{3,}/g, '\n\n')
    .trim()
    .slice(0, 1200)
}

function cleanAuthorUrl(raw: unknown): string | null {
  if (typeof raw !== 'string' || !raw.trim()) return ''
  const trimmed = raw.trim()
  const withProto = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`
  if (withProto.length > 200) return null
  try {
    const parsed = new URL(withProto)
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null
    if (!parsed.hostname.includes('.')) return null
    return parsed.toString()
  } catch {
    return null
  }
}

interface SummaryRow {
  total: number | null
  senders: number | null
  furthest_km: number | null
}

interface SectionRow {
  section_slug: string
  total: number
}

interface ViewerSignalRow {
  section_slug: string
  count: number
}

interface PublicNoteRow {
  id: number
  parent_id: number | null
  section_slug: string
  section_title: string
  author_name: string
  author_url: string
  github_login: string
  body: string
  distance_km: number | null
  created_at: number
}

async function readPostState(db: D1Database, postSlug: string, voterHash: string) {
  const [summaryRes, sectionRes, viewerRes] = await db.batch([
    db
      .prepare(
        `SELECT COALESCE(SUM(count), 0) AS total,
                COUNT(*) AS senders,
                MAX(distance_km) AS furthest_km
           FROM signals
          WHERE post_slug = ? AND section_slug = ''`,
      )
      .bind(postSlug),
    db
      .prepare(
        `SELECT section_slug, COALESCE(SUM(count), 0) AS total
           FROM signals
          WHERE post_slug = ? AND section_slug != ''
          GROUP BY section_slug`,
      )
      .bind(postSlug),
    db
      .prepare('SELECT section_slug, count FROM signals WHERE post_slug = ? AND voter_hash = ?')
      .bind(postSlug, voterHash),
  ])

  const summary = (summaryRes?.results[0] as SummaryRow | undefined) ?? {
    total: 0,
    senders: 0,
    furthest_km: null,
  }
  const sections: Record<string, number> = {}
  for (const row of (sectionRes?.results ?? []) as unknown as SectionRow[]) {
    sections[row.section_slug] = Number(row.total)
  }

  let viewerCount = 0
  const viewerSections: Record<string, number> = {}
  for (const row of (viewerRes?.results ?? []) as unknown as ViewerSignalRow[]) {
    if (row.section_slug === '') viewerCount = Number(row.count)
    else viewerSections[row.section_slug] = Number(row.count)
  }

  return {
    total: Number(summary.total ?? 0),
    senders: Number(summary.senders ?? 0),
    furthestKm: summary.furthest_km === null ? null : Number(summary.furthest_km),
    viewerCount,
    sections,
    viewerSections,
  }
}

async function handleGetSignals(request: CfRequest, env: Env, url: URL): Promise<Response> {
  const postSlug = url.searchParams.get('post') ?? ''
  if (!POST_SLUG_RE.test(postSlug)) return json({ error: 'Invalid post' }, 400)

  const secret = secretOf(env, url)
  if (!env.DB || !secret) {
    return json({
      configured: false,
      total: 0,
      senders: 0,
      furthestKm: null,
      viewerCount: 0,
      sections: {},
      viewerSections: {},
      notes: [],
      viewer: { github: null, githubName: null, githubEnabled: false },
      token: '',
    })
  }

  const [{ voterHash }, ghProfile, token] = await Promise.all([
    voterHashes(request, secret),
    readVerifiedGitHubProfile(request, env),
    issueChallenge(secret, postSlug),
  ])

  const [state, notesRes] = await Promise.all([
    readPostState(env.DB, postSlug, voterHash),
    env.DB.prepare(
      `SELECT id, parent_id, section_slug, section_title, author_name, author_url, github_login,
              body, distance_km, created_at
         FROM notes
        WHERE post_slug = ? AND status = 'approved'
        ORDER BY created_at DESC
        LIMIT 200`,
    )
      .bind(postSlug)
      .all<PublicNoteRow>(),
  ])

  return json({
    configured: true,
    ...state,
    notes: notesRes.results.map((n) => ({
      id: n.id,
      parentId: n.parent_id,
      sectionSlug: n.section_slug,
      sectionTitle: n.section_title,
      authorName: n.author_name,
      authorUrl: n.author_url,
      githubLogin: n.github_login,
      body: n.body,
      distanceKm: n.distance_km,
      createdAt: n.created_at,
    })),
    viewer: {
      github: ghProfile?.login ?? null,
      githubName: ghProfile?.name ?? null,
      githubEnabled: Boolean(env.GITHUB_CLIENT_ID && env.GITHUB_CLIENT_SECRET),
    },
    token,
  })
}

async function handlePostSignal(request: CfRequest, env: Env, url: URL): Promise<Response> {
  if (!sameOrigin(request, url)) return json({ error: 'Cross-origin rejected' }, 403)
  const secret = secretOf(env, url)
  if (!env.DB || !secret) return json({ error: 'Backend not configured' }, 503)

  let payload: { post?: unknown; section?: unknown; add?: unknown }
  try {
    payload = (await request.json()) as { post?: unknown; section?: unknown; add?: unknown }
  } catch {
    return json({ error: 'Invalid JSON' }, 400)
  }

  const postSlug = typeof payload.post === 'string' ? payload.post : ''
  const sectionSlug = typeof payload.section === 'string' ? payload.section : ''
  const add = typeof payload.add === 'number' && Number.isInteger(payload.add) ? payload.add : 1
  if (!POST_SLUG_RE.test(postSlug) || !SECTION_SLUG_RE.test(sectionSlug) || add < 1 || add > 5) {
    return json({ error: 'Invalid signal payload' }, 400)
  }

  const { voterHash, ipHash } = await voterHashes(request, secret)
  if (env.SIGNAL_LIMITER) {
    const { success } = await env.SIGNAL_LIMITER.limit({ key: ipHash })
    if (!success) {
      return json({ error: 'Slow down a moment.', retryAfter: 60 }, 429, { 'Retry-After': '60' })
    }
  }
  const sigLimit = await checkRateLimit(env.DB, `sig:${ipHash}`, 25, 60)
  if (!sigLimit.allowed) {
    return json({ error: 'Slow down a moment.', retryAfter: sigLimit.retryAfter }, 429, {
      'Retry-After': String(sigLimit.retryAfter),
    })
  }

  const distanceKm = distanceFromRigaKm(request.cf?.latitude, request.cf?.longitude)
  const now = Math.floor(Date.now() / 1000)
  const maxPerTarget = sectionSlug === '' ? 5 : 1

  await env.DB.prepare(
    `INSERT INTO signals (post_slug, section_slug, voter_hash, count, distance_km, created_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT (post_slug, section_slug, voter_hash) DO UPDATE SET
       count = MIN(?, signals.count + excluded.count),
       distance_km = COALESCE(excluded.distance_km, signals.distance_km)`,
  )
    .bind(
      postSlug,
      sectionSlug,
      voterHash,
      Math.min(maxPerTarget, add),
      distanceKm,
      now,
      maxPerTarget,
    )
    .run()

  const state = await readPostState(env.DB, postSlug, voterHash)
  return json(state)
}

async function handlePostNote(
  request: CfRequest,
  env: Env,
  url: URL,
  ctx: ExecutionContext,
): Promise<Response> {
  if (!sameOrigin(request, url)) return json({ error: 'Cross-origin rejected.' }, 403)
  const secret = secretOf(env, url)
  if (!env.DB || !secret) return json({ error: 'Backend not configured.' }, 503)

  let payload: {
    post?: unknown
    parentId?: unknown
    sectionSlug?: unknown
    sectionTitle?: unknown
    name?: unknown
    url?: unknown
    body?: unknown
    token?: unknown
    pow?: unknown
    company?: unknown
  }
  try {
    payload = (await request.json()) as typeof payload
  } catch {
    return json({ error: 'Invalid JSON.' }, 400)
  }

  // Honeypot: hidden input filled by naive bots.
  if (typeof payload.company === 'string' && payload.company.trim() !== '') {
    return json({ ok: true, status: 'pending' })
  }

  const postSlug = typeof payload.post === 'string' ? payload.post : ''
  const rawSectionSlug = typeof payload.sectionSlug === 'string' ? payload.sectionSlug : ''
  if (!POST_SLUG_RE.test(postSlug) || !SECTION_SLUG_RE.test(rawSectionSlug)) {
    return json({ error: 'Invalid post target.' }, 400)
  }

  let resolvedParentId: number | null = null
  let replyTarget: { authorName: string; body: string } | null = null
  if (payload.parentId !== undefined && payload.parentId !== null) {
    const requestedParent = Number(payload.parentId)
    if (!Number.isInteger(requestedParent) || requestedParent <= 0) {
      return json({ error: 'Invalid reply target.' }, 400)
    }
    const parentRow = await env.DB.prepare(
      `SELECT id, author_name, body
         FROM notes
        WHERE id = ? AND post_slug = ? AND status = 'approved'`,
    )
      .bind(requestedParent, postSlug)
      .first<{ id: number; author_name: string; body: string }>()
    if (!parentRow) {
      return json({ error: 'Note being replied to was not found.' }, 404)
    }
    resolvedParentId = parentRow.id
    replyTarget = { authorName: parentRow.author_name, body: parentRow.body }
  }

  const sectionSlug = resolvedParentId ? '' : rawSectionSlug
  const sectionTitle = sectionSlug ? cleanLine(payload.sectionTitle, 90) : ''

  const token = typeof payload.token === 'string' ? payload.token : ''
  const pow = typeof payload.pow === 'string' ? payload.pow : ''
  const challenge = await verifyChallenge(secret, postSlug, token)
  if (!challenge.ok) return json({ error: challenge.reason }, 400)

  const powOk = await verifyProofOfWork(token, pow, 4)
  if (!powOk) return json({ error: 'Verification check failed. Try submitting again.' }, 400)

  const githubLogin = (await readVerifiedGitHub(request, env)) ?? ''
  const isSiteOwner = githubLogin.toLowerCase() === 'tomszir'
  const isLocalDev = url.protocol === 'http:'

  const { ipHash } = await voterHashes(request, secret)
  const now = Math.floor(Date.now() / 1000)

  if (!isSiteOwner) {
    if (env.NOTE_LIMITER) {
      const { success } = await env.NOTE_LIMITER.limit({ key: ipHash })
      if (!success) {
        return json(
          { error: 'Too many notes recently. Try again shortly.', retryAfter: 120 },
          429,
          { 'Retry-After': '120' },
        )
      }
    }
    const maxPer10m = isLocalDev ? 30 : 5
    const shortLimit = await checkRateLimit(env.DB, `note10m:${ipHash}`, maxPer10m, 600)
    if (!shortLimit.allowed) {
      return json(
        {
          error: 'Too many notes recently. Try again shortly.',
          retryAfter: shortLimit.retryAfter,
        },
        429,
        { 'Retry-After': String(shortLimit.retryAfter) },
      )
    }

    const dayRow = await env.DB.prepare(
      'SELECT COUNT(*) AS cnt, MIN(created_at) AS oldest FROM notes WHERE ip_hash = ? AND created_at > ?',
    )
      .bind(ipHash, now - 86_400)
      .first<{ cnt: number; oldest: number | null }>()
    if ((dayRow?.cnt ?? 0) >= (isLocalDev ? 50 : 12)) {
      const retryAfter = Math.max(60, (dayRow?.oldest ?? now) + 86_400 - now)
      return json({ error: 'Daily note limit reached.', retryAfter }, 429, {
        'Retry-After': String(retryAfter),
      })
    }
  }

  const rawName = cleanLine(payload.name, 48)
  const authorName = rawName || (githubLogin ? githubLogin : '')
  if (authorName.length < 1) {
    return json({ error: 'Add a name or handle.' }, 400)
  }

  // Only verified GitHub users may attach an author website link.
  const authorUrl = githubLogin ? cleanAuthorUrl(payload.url) : ''
  if (authorUrl === null) {
    return json({ error: 'Website must be a valid http(s) address.' }, 400)
  }

  const body = cleanBody(payload.body)
  if (body.length < 2) {
    return json({ error: 'Write a note first.' }, 400)
  }
  const linkCount = (body.match(/https?:\/\//gi) ?? []).length
  if (!githubLogin && linkCount > 0) {
    return json({ error: 'Verify @github to include links in a note.' }, 400)
  }
  if (linkCount > 2) {
    return json({ error: 'At most two links in a note.' }, 400)
  }

  const duplicate = await env.DB.prepare(
    'SELECT id FROM notes WHERE post_slug = ? AND body = ? AND created_at > ? LIMIT 1',
  )
    .bind(postSlug, body, now - 86_400)
    .first<{ id: number }>()
  if (duplicate) {
    return json({ error: 'That note was already sent.' }, 409)
  }

  const moderation = isSiteOwner
    ? { verdict: 'approve' as const, reason: 'owner:@tomszir' }
    : await moderateNote(env, {
        postSlug,
        sectionTitle,
        authorName,
        authorUrl,
        githubLogin,
        body,
        replyTo: replyTarget,
      })

  if (moderation.verdict === 'reject') {
    await env.DB.prepare(
      `INSERT INTO notes (
         parent_id, post_slug, section_slug, section_title, author_name, author_url, github_login,
         body, distance_km, status, mod_reason, ip_hash, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'rejected', ?, ?, ?)`,
    )
      .bind(
        resolvedParentId,
        postSlug,
        sectionSlug,
        sectionTitle,
        authorName,
        authorUrl,
        githubLogin,
        body,
        null,
        moderation.reason,
        ipHash,
        now,
      )
      .run()
    return json({ error: 'Note could not be posted.' }, 422)
  }

  const status: 'approved' | 'pending' = moderation.verdict === 'approve' ? 'approved' : 'pending'
  const distanceKm = distanceFromRigaKm(request.cf?.latitude, request.cf?.longitude)

  const insert = await env.DB.prepare(
    `INSERT INTO notes (
       parent_id, post_slug, section_slug, section_title, author_name, author_url, github_login,
       body, distance_km, status, mod_reason, ip_hash, created_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      resolvedParentId,
      postSlug,
      sectionSlug,
      sectionTitle,
      authorName,
      authorUrl,
      githubLogin,
      body,
      distanceKm,
      status,
      moderation.reason,
      ipHash,
      now,
    )
    .run()

  const id = insert.meta.last_row_id
  if (!isSiteOwner) {
    ctx.waitUntil(
      sendTelegramAlert(env, {
        id,
        parentAuthor: replyTarget?.authorName,
        postSlug,
        sectionTitle,
        authorName,
        authorUrl,
        githubLogin,
        body,
        distanceKm,
        status,
        modReason: moderation.reason,
        origin: url.origin,
      }),
    )
  }

  const nextToken = await issueChallenge(secret, postSlug)
  return json({
    ok: true,
    status,
    token: nextToken,
    note:
      status === 'approved'
        ? {
            id,
            parentId: resolvedParentId,
            sectionSlug,
            sectionTitle,
            authorName,
            authorUrl,
            githubLogin,
            body,
            distanceKm,
            createdAt: now,
          }
        : null,
  })
}

async function handleDeleteNote(request: CfRequest, env: Env, url: URL): Promise<Response> {
  if (!sameOrigin(request, url)) return json({ error: 'Cross-origin rejected.' }, 403)
  if (!env.DB) return json({ error: 'Backend not configured.' }, 503)

  const githubLogin = await readVerifiedGitHub(request, env)
  if (githubLogin?.toLowerCase() !== 'tomszir') {
    return json({ error: 'Forbidden.' }, 403)
  }

  let payload: { id?: unknown }
  try {
    payload = (await request.json()) as { id?: unknown }
  } catch {
    return json({ error: 'Invalid JSON.' }, 400)
  }

  const id = Number(payload.id)
  if (!Number.isInteger(id) || id <= 0) {
    return json({ error: 'Invalid note ID.' }, 400)
  }

  const res = await env.DB.prepare(
    `WITH RECURSIVE tree(id) AS (
       SELECT ?
       UNION ALL
       SELECT n.id FROM notes n JOIN tree t ON n.parent_id = t.id
     )
     DELETE FROM notes WHERE id IN (SELECT id FROM tree)`,
  )
    .bind(id)
    .run()

  return json({ ok: true, deleted: res.meta.changes })
}

export default {
  async fetch(request: CfRequest, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = publicUrl(request)
    const { pathname } = url

    if (env.DB) {
      await ensureSchema(env.DB)
      ctx.waitUntil(ensureTelegramWebhook(env, url))
    }

    if (pathname === '/api/signals' && request.method === 'GET') {
      return handleGetSignals(request, env, url)
    }
    if (pathname === '/api/signals' && request.method === 'POST') {
      return handlePostSignal(request, env, url)
    }
    if (pathname === '/api/notes' && request.method === 'POST') {
      return handlePostNote(request, env, url, ctx)
    }
    if (pathname === '/api/notes/delete' && request.method === 'POST') {
      return handleDeleteNote(request, env, url)
    }
    if (pathname === '/api/event' && request.method === 'POST') {
      if (!sameOrigin(request, url)) return new Response(null, { status: 403 })
      return handleAnalyticsEvent(request, env, ctx)
    }
    if (pathname === '/api/verify/github' && request.method === 'GET') {
      return startGitHubVerify(request, env)
    }
    if (pathname === '/api/verify/github/callback' && request.method === 'GET') {
      return finishGitHubVerify(request, env)
    }
    if (pathname === '/api/verify/logout' && request.method === 'POST') {
      if (!sameOrigin(request, url)) return new Response(null, { status: 403 })
      return clearGitHubVerify(request)
    }
    if (pathname === '/api/telegram' && request.method === 'POST') {
      return handleTelegramWebhook(request, env)
    }
    if (pathname === '/api/mod' && (request.method === 'GET' || request.method === 'POST')) {
      return handleSignedModPage(request, env)
    }

    return json({ error: 'Not found' }, 404)
  },
}
