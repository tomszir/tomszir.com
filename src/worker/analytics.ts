import { distanceFromRigaKm } from './crypto'
import type { CfRequest, Env, ExecutionContext } from './types'

const BOT_UA = /bot|crawler|spider|slurp|headless|lighthouse|preview|facebookexternalhit|curl|wget/i
const VALID_EVENTS = new Set(['view', 'read', 'try', 'install'])

function cleanPath(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.split('?')[0]?.split('#')[0]?.replace(/\/+$/, '') || '/'
  if (!trimmed.startsWith('/') || trimmed.length > 120 || /[^a-zA-Z0-9/_.-]/.test(trimmed)) {
    return null
  }
  return trimmed
}

function cleanReferrerHost(raw: unknown, ownHost: string): string {
  if (typeof raw !== 'string' || !raw) return 'direct'
  try {
    const refUrl = new URL(raw)
    const host = refUrl.hostname.replace(/^www\./, '').toLowerCase()
    if (!host || host === ownHost || host === 'localhost' || host === '127.0.0.1') {
      return 'internal'
    }
    return host.slice(0, 80)
  } catch {
    return 'direct'
  }
}

function deviceClass(ua: string): 'mobile' | 'tablet' | 'desktop' {
  if (/ipad|tablet/i.test(ua)) return 'tablet'
  if (/mobi|android|iphone/i.test(ua)) return 'mobile'
  return 'desktop'
}

/** Records a cookie-free, zero-PII event to Workers Analytics Engine + D1 daily rollups. */
export async function handleAnalyticsEvent(
  request: CfRequest,
  env: Env,
  ctx: ExecutionContext,
): Promise<Response> {
  const ua = request.headers.get('user-agent') ?? ''
  if (!ua || BOT_UA.test(ua)) {
    return new Response(null, { status: 204 })
  }

  let body: { t?: unknown; p?: unknown; r?: unknown }
  try {
    body = (await request.json()) as { t?: unknown; p?: unknown; r?: unknown }
  } catch {
    return new Response(null, { status: 400 })
  }

  const event = typeof body.t === 'string' && VALID_EVENTS.has(body.t) ? body.t : null
  const path = cleanPath(body.p)
  if (!event || !path) {
    return new Response(null, { status: 400 })
  }

  const url = new URL(request.url)
  const referrer = cleanReferrerHost(body.r, url.hostname.replace(/^www\./, ''))
  const country = (request.cf?.country ?? 'XX').slice(0, 2).toUpperCase()
  const device = deviceClass(ua)
  const distanceKm = distanceFromRigaKm(request.cf?.latitude, request.cf?.longitude) ?? -1

  env.ANALYTICS?.writeDataPoint({
    blobs: [event, path, referrer, country, device],
    doubles: [1, distanceKm],
    indexes: [path],
  })

  if (env.DB) {
    const db = env.DB
    const day = new Date().toISOString().slice(0, 10)
    const statements = [
      db
        .prepare(
          `INSERT INTO daily_events (day, path, event, count) VALUES (?, ?, ?, 1)
           ON CONFLICT (day, path, event) DO UPDATE SET count = count + 1`,
        )
        .bind(day, path, event),
    ]

    if (event === 'view') {
      if (referrer !== 'internal') {
        statements.push(
          db
            .prepare(
              `INSERT INTO daily_sources (day, kind, value, count) VALUES (?, 'referrer', ?, 1)
               ON CONFLICT (day, kind, value) DO UPDATE SET count = count + 1`,
            )
            .bind(day, referrer),
        )
      }
      statements.push(
        db
          .prepare(
            `INSERT INTO daily_sources (day, kind, value, count) VALUES (?, 'country', ?, 1)
             ON CONFLICT (day, kind, value) DO UPDATE SET count = count + 1`,
          )
          .bind(day, country),
        db
          .prepare(
            `INSERT INTO daily_sources (day, kind, value, count) VALUES (?, 'device', ?, 1)
             ON CONFLICT (day, kind, value) DO UPDATE SET count = count + 1`,
          )
          .bind(day, device),
      )
    }

    ctx.waitUntil(db.batch(statements).catch(() => {}))
  }

  return new Response(null, { status: 204 })
}
