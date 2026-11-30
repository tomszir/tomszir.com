/**
 * WebCrypto helpers for stateless HMAC tokens, privacy-preserving IP hashes, cookies,
 * proof-of-work verification, and great-circle distance from Riga.
 */

const RIGA_LAT = 56.95
const RIGA_LON = 24.11
const RAD = Math.PI / 180
const EARTH_KM = 6371

const encoder = new TextEncoder()

function toHex(bytes: ArrayBuffer | Uint8Array): string {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)
  let out = ''
  for (const byte of view) out += byte.toString(16).padStart(2, '0')
  return out
}

export function randomHex(byteLength = 12): string {
  const bytes = new Uint8Array(byteLength)
  crypto.getRandomValues(bytes)
  return toHex(bytes)
}

async function importKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  )
}

export async function hmacHex(secret: string, message: string): Promise<string> {
  const key = await importKey(secret)
  const sig = await crypto.subtle.sign('HMAC', key, encoder.encode(message))
  return toHex(sig)
}

/** Constant-time string comparison so signatures and webhook tokens can't leak via timing. */
export function timingSafeEqual(a: string, b: string): boolean {
  const aBytes = encoder.encode(a)
  const bBytes = encoder.encode(b)
  if (aBytes.length !== bBytes.length) return false
  let diff = 0
  for (let i = 0; i < aBytes.length; i++) {
    diff |= (aBytes[i] ?? 0) ^ (bBytes[i] ?? 0)
  }
  return diff === 0
}

export async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(input))
  return toHex(digest)
}

/** Checks that `SHA-256("${token}:${nonce}")` starts with `hexZeros` leading `'0'` hex nibbles (4 bits each). */
export async function verifyProofOfWork(
  token: string,
  nonce: string,
  hexZeros = 4,
): Promise<boolean> {
  if (!nonce || nonce.length > 64) return false
  const hash = await sha256Hex(`${token}:${nonce}`)
  for (let i = 0; i < hexZeros; i++) {
    if (hash.charCodeAt(i) !== 48) return false
  }
  return true
}

/** Issues a signed form challenge token `${unixSec}.${randomHex}.${hmac32}`. */
export async function issueChallenge(secret: string, postSlug: string): Promise<string> {
  const ts = Math.floor(Date.now() / 1000)
  const nonce = randomHex(8)
  const payload = `${ts}.${nonce}`
  const sig = (await hmacHex(secret, `challenge:${postSlug}:${payload}`)).slice(0, 32)
  return `${payload}.${sig}`
}

export async function verifyChallenge(
  secret: string,
  postSlug: string,
  token: string,
  minAgeSec = 3,
  maxAgeSec = 7200,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const parts = token.split('.')
  if (parts.length !== 3) return { ok: false, reason: 'Invalid form token.' }
  const [tsRaw, nonce, sig] = parts
  const ts = Number(tsRaw)
  if (!Number.isInteger(ts) || !nonce || !sig) return { ok: false, reason: 'Invalid form token.' }

  const now = Math.floor(Date.now() / 1000)
  const age = now - ts
  if (age < minAgeSec) return { ok: false, reason: 'Submitted a bit too fast. Wait a moment.' }
  if (age > maxAgeSec) return { ok: false, reason: 'Form expired. Reload and submit again.' }

  const expected = (await hmacHex(secret, `challenge:${postSlug}:${tsRaw}.${nonce}`)).slice(0, 32)
  if (!timingSafeEqual(sig, expected)) return { ok: false, reason: 'Invalid form signature.' }
  return { ok: true }
}

/** Great-circle distance from Riga (`56.95°N, 24.11°E`), coarsened to 10 km steps (0 within 25 km). */
export function distanceFromRigaKm(latRaw?: string, lonRaw?: string): number | null {
  if (!latRaw || !lonRaw) return null
  const lat = Number(latRaw)
  const lon = Number(lonRaw)
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null
  const dLat = (lat - RIGA_LAT) * RAD
  const dLon = (lon - RIGA_LON) * RAD
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(RIGA_LAT * RAD) * Math.cos(lat * RAD) * Math.sin(dLon / 2) ** 2
  const km = 2 * EARTH_KM * Math.asin(Math.min(1, Math.sqrt(a)))
  if (km <= 25) return 0
  return Math.round(km / 10) * 10
}

export function parseCookies(header: string | null): Map<string, string> {
  const map = new Map<string, string>()
  if (!header) return map
  for (const part of header.split(';')) {
    const eq = part.indexOf('=')
    if (eq === -1) continue
    const key = part.slice(0, eq).trim()
    const val = part.slice(eq + 1).trim()
    if (key) map.set(key, val)
  }
  return map
}

/**
 * Preserves the local `http://localhost:<port>` origin under `wrangler dev`, which rewrites both
 * `request.url` and `Host` to the configured custom domain (`http://tomszir.com`). Never triggers
 * over `https:` in production.
 */
export function publicUrl(request: Request): URL {
  const url = new URL(request.url)
  if (url.protocol !== 'http:') return url

  const paramOrigin = url.searchParams.get('local_origin')
  if (paramOrigin && /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(paramOrigin)) {
    return new URL(`${paramOrigin}${url.pathname}${url.search}`)
  }

  const host = request.headers.get('host')
  if (host && /^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host)) {
    return new URL(`http://${host}${url.pathname}${url.search}`)
  }

  for (const hdr of [request.headers.get('origin'), request.headers.get('referer')]) {
    if (!hdr) continue
    try {
      const parsed = new URL(hdr)
      if (
        parsed.protocol === 'http:' &&
        (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1')
      ) {
        return new URL(`${parsed.origin}${url.pathname}${url.search}`)
      }
    } catch {}
  }

  // Over plain `http:` (local `wrangler dev` with Referer stripped), never send `http://tomszir.com`.
  return new URL(`http://localhost:8787${url.pathname}${url.search}`)
}
