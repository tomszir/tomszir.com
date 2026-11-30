import { hmacHex, sha256Hex, timingSafeEqual } from './crypto'
import type { D1Database, Env } from './types'

export type ModAction = 'approve' | 'hold' | 'delete'

const FOREVER_UNIX = 9_999_999_999
let webhookVerifiedInIsolate = false

interface NoteAlert {
  id: number
  parentAuthor?: string | undefined
  postSlug: string
  sectionTitle: string
  authorName: string
  authorUrl: string
  githubLogin: string
  body: string
  distanceKm: number | null
  status: 'approved' | 'pending'
  modReason: string
  origin: string
}

function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
}

export async function signModLink(
  secret: string,
  origin: string,
  id: number,
  action: ModAction,
): Promise<string> {
  const sig = (await hmacHex(secret, `mod:${id}:${action}`)).slice(0, 32)
  return `${origin}/api/mod?id=${id}&do=${action}&sig=${sig}`
}

async function applyModAction(db: D1Database, id: number, action: ModAction): Promise<boolean> {
  if (action === 'delete') {
    const res = await db
      .prepare(
        `WITH RECURSIVE tree(id) AS (
           SELECT ?
           UNION ALL
           SELECT n.id FROM notes n JOIN tree t ON n.parent_id = t.id
         )
         DELETE FROM notes WHERE id IN (SELECT id FROM tree)`,
      )
      .bind(id)
      .run()
    return res.meta.changes > 0
  }
  const status = action === 'approve' ? 'approved' : 'pending'
  const res = await db
    .prepare('UPDATE notes SET status = ?, mod_reason = ? WHERE id = ?')
    .bind(status, `manual:${action}`, id)
    .run()
  return res.meta.changes > 0
}

/** Sends a Telegram push notification with inline Approve / Hold / Delete callback buttons. */
export async function sendTelegramAlert(env: Env, note: NoteAlert): Promise<void> {
  if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_CHAT_ID) return

  const badge = note.status === 'approved' ? '🟢 Auto-approved' : '🟠 Held for review'
  const dist =
    note.distanceKm === null
      ? ''
      : note.distanceKm === 0
        ? ' · Riga'
        : ` · ${note.distanceKm.toLocaleString('en-US')} km`
  const who = note.githubLogin
    ? `${escapeHtml(note.authorName)} (verified @${escapeHtml(note.githubLogin)})`
    : escapeHtml(note.authorName)
  const section = note.sectionTitle ? ` · § ${escapeHtml(note.sectionTitle)}` : ''
  const postUrl = `${note.origin}/${note.postSlug}#signals`

  const lines = [
    `<b>${badge}</b> · <a href="${escapeHtml(postUrl)}">${escapeHtml(note.postSlug)}</a>${section}`,
    note.parentAuthor ? `<b>Reply to:</b> ${escapeHtml(note.parentAuthor)}` : '',
    `<b>From:</b> ${who}${dist}`,
    note.authorUrl ? `<b>Link:</b> ${escapeHtml(note.authorUrl)}` : '',
    note.modReason ? `<b>AI:</b> <code>${escapeHtml(note.modReason)}</code>` : '',
  ].filter(Boolean)
  lines.push('', escapeHtml(note.body))

  const buttons =
    note.status === 'pending'
      ? [
          { text: '✓ Approve', callback_data: `approve:${note.id}` },
          { text: '✕ Delete', callback_data: `delete:${note.id}` },
        ]
      : [
          { text: 'Hold', callback_data: `hold:${note.id}` },
          { text: '✕ Delete', callback_data: `delete:${note.id}` },
        ]

  try {
    await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: env.TELEGRAM_CHAT_ID,
        text: lines.join('\n'),
        parse_mode: 'HTML',
        disable_web_page_preview: true,
        reply_markup: { inline_keyboard: [buttons] },
      }),
      signal: AbortSignal.timeout(5000),
    })
  } catch {
    // Notification errors never fail the reader's request; D1 holds the note safely.
  }
}

interface TelegramUpdate {
  callback_query?: {
    id: string
    data?: string
    from?: { id: number }
    message?: {
      message_id: number
      chat?: { id: number }
      text?: string
    }
  }
}

/** Handles inline button taps from Telegram (`POST /api/telegram`). */
export async function handleTelegramWebhook(request: Request, env: Env): Promise<Response> {
  if (!env.DB || !env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_CHAT_ID || !env.TELEGRAM_WEBHOOK_SECRET) {
    return new Response('Not configured', { status: 503 })
  }

  const secretHeader = request.headers.get('x-telegram-bot-api-secret-token') ?? ''
  if (!timingSafeEqual(secretHeader, env.TELEGRAM_WEBHOOK_SECRET)) {
    return new Response('Forbidden', { status: 403 })
  }

  const update = (await request.json()) as TelegramUpdate
  const cq = update.callback_query
  if (!cq?.data) return new Response('ok', { status: 200 })

  const chatId = String(cq.message?.chat?.id ?? cq.from?.id ?? '')
  if (chatId !== String(env.TELEGRAM_CHAT_ID)) {
    return new Response('Forbidden', { status: 403 })
  }

  const [actionRaw, idRaw] = cq.data.split(':')
  const id = Number(idRaw)
  if (
    (actionRaw !== 'approve' && actionRaw !== 'hold' && actionRaw !== 'delete') ||
    !Number.isInteger(id)
  ) {
    return new Response('ok', { status: 200 })
  }

  const changed = await applyModAction(env.DB, id, actionRaw)
  const label = !changed
    ? 'Note already removed'
    : actionRaw === 'approve'
      ? 'Approved ✓'
      : actionRaw === 'hold'
        ? 'Moved to hold'
        : 'Deleted ✕'

  const apiBase = `https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}`
  await fetch(`${apiBase}/answerCallbackQuery`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ callback_query_id: cq.id, text: label }),
  })

  if (cq.message?.message_id && cq.message.chat?.id) {
    const nextKeyboard =
      !changed || actionRaw === 'delete'
        ? []
        : actionRaw === 'approve'
          ? [
              [
                { text: 'Hold', callback_data: `hold:${id}` },
                { text: '✕ Delete', callback_data: `delete:${id}` },
              ],
            ]
          : [
              [
                { text: '✓ Approve', callback_data: `approve:${id}` },
                { text: '✕ Delete', callback_data: `delete:${id}` },
              ],
            ]

    const originalText = cq.message.text ?? ''
    const stripped = originalText.replace(/\n\n— .*$/, '')
    await fetch(`${apiBase}/editMessageText`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: cq.message.chat.id,
        message_id: cq.message.message_id,
        text: `${stripped}\n\n— ${label}`,
        disable_web_page_preview: true,
        reply_markup: { inline_keyboard: nextKeyboard },
      }),
    })
  }

  return new Response('ok', { status: 200 })
}

/**
 * Registers `/api/telegram` with Telegram automatically on first HTTPS boot (or whenever the bot
 * token, webhook secret, or origin changes). Persists a hash in D1 so new Worker isolates across
 * regions don't re-call Telegram's rate-limited `setWebhook` API, and skips plain `http:` so local
 * `wrangler dev` never hijacks the production webhook.
 */
export async function ensureTelegramWebhook(env: Env, url: URL): Promise<void> {
  if (webhookVerifiedInIsolate || url.protocol !== 'https:') return
  if (!env.DB || !env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_WEBHOOK_SECRET) return

  webhookVerifiedInIsolate = true
  try {
    const webhookUrl = `${url.origin}/api/telegram`
    const cfgHash = (
      await sha256Hex(`${env.TELEGRAM_BOT_TOKEN}:${env.TELEGRAM_WEBHOOK_SECRET}:${webhookUrl}`)
    ).slice(0, 16)
    const bucket = `tg_hook:${cfgHash}`

    const existing = await env.DB.prepare('SELECT 1 AS ok FROM rate_limits WHERE bucket = ?')
      .bind(bucket)
      .first<{ ok: number }>()
    if (existing) return

    const res = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/setWebhook`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        url: webhookUrl,
        secret_token: env.TELEGRAM_WEBHOOK_SECRET,
        allowed_updates: ['callback_query'],
      }),
      signal: AbortSignal.timeout(5000),
    })
    const data = (await res.json()) as { ok?: boolean }
    if (res.ok && data.ok) {
      await env.DB.prepare(
        `INSERT INTO rate_limits (bucket, hits, reset_at) VALUES (?, 1, ?)
         ON CONFLICT (bucket) DO UPDATE SET reset_at = excluded.reset_at`,
      )
        .bind(bucket, FOREVER_UNIX)
        .run()
    } else {
      webhookVerifiedInIsolate = false
    }
  } catch {
    webhookVerifiedInIsolate = false
  }
}

/**
 * Signed browser fallback (`/api/mod?id=...&do=approve|delete&sig=...`).
 * `GET` renders a read-only confirmation button so link-preview bots can never trigger an action;
 * `POST` performs the mutation.
 */
export async function handleSignedModPage(request: Request, env: Env): Promise<Response> {
  if (!env.DB || !env.HMAC_SECRET) {
    return new Response('Not configured', { status: 503 })
  }
  const url = new URL(request.url)
  const id = Number(url.searchParams.get('id'))
  const action = url.searchParams.get('do')
  const sig = url.searchParams.get('sig') ?? ''

  if (
    !Number.isInteger(id) ||
    (action !== 'approve' && action !== 'hold' && action !== 'delete') ||
    !sig
  ) {
    return new Response('Bad request', { status: 400 })
  }

  const expected = (await hmacHex(env.HMAC_SECRET, `mod:${id}:${action}`)).slice(0, 32)
  if (!timingSafeEqual(sig, expected)) {
    return new Response('Invalid signature', { status: 403 })
  }

  const headers = {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Security-Policy':
      "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'",
    'Cache-Control': 'no-store',
  }

  if (request.method === 'POST') {
    const changed = await applyModAction(env.DB, id, action)
    const resultText = changed ? `Done: ${action} (#${id})` : `Note #${id} not found.`
    return new Response(
      `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Moderation</title><style>body{font:16px/1.5 system-ui,sans-serif;background:#0b0b0a;color:#e9e8e3;display:grid;place-items:center;min-height:100dvh;margin:0}main{background:#141413;padding:24px 28px;border-radius:16px}</style><main><p>${escapeHtml(resultText)}</p></main></html>`,
      { status: 200, headers },
    )
  }

  const note = await env.DB.prepare(
    'SELECT author_name, post_slug, body, status FROM notes WHERE id = ?',
  )
    .bind(id)
    .first<{ author_name: string; post_slug: string; body: string; status: string }>()

  const preview = note
    ? `<p><strong>${escapeHtml(note.author_name)}</strong> on <code>${escapeHtml(note.post_slug)}</code> (${escapeHtml(note.status)})</p><blockquote>${escapeHtml(note.body)}</blockquote>`
    : `<p>Note #${id} is already deleted.</p>`

  return new Response(
    `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Confirm ${escapeHtml(action)}</title><style>body{font:16px/1.5 system-ui,sans-serif;background:#0b0b0a;color:#e9e8e3;display:grid;place-items:center;min-height:100dvh;margin:0;padding:16px}main{max-width:480px;width:100%;background:#141413;padding:24px;border-radius:16px}blockquote{margin:12px 0;padding:12px;background:#1b1b19;border-radius:10px;white-space:pre-wrap}button{font:500 15px inherit;padding:12px 18px;border:0;border-radius:8px;background:#ff6b35;color:#0b0b0a;cursor:pointer}</style><main>${preview}${note ? `<form method="post"><button type="submit">Confirm: ${escapeHtml(action)} #${id}</button></form>` : ''}</main></html>`,
    { status: 200, headers },
  )
}
