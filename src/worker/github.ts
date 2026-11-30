import { hmacHex, parseCookies, publicUrl, randomHex, timingSafeEqual } from './crypto'
import type { Env } from './types'

const STATE_COOKIE = 'gh_oauth_state'
const USER_COOKIE_PROD = '__Host-gh'
const USER_COOKIE_DEV = 'gh_verified'
const THIRTY_DAYS = 30 * 24 * 60 * 60

export interface VerifiedGitHubProfile {
  login: string
  name: string
}

const legacyProfileCache = new Map<string, string>()

function cookieName(url: URL): string {
  return url.protocol === 'https:' ? USER_COOKIE_PROD : USER_COOKIE_DEV
}

function cookieFlags(url: URL, maxAge: number): string {
  const secure = url.protocol === 'https:' ? '; Secure' : ''
  return `Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure}`
}

function safeReturnPath(raw: string | null): string {
  if (!raw) return '/writing'
  if (/^\/(writing|building)\/[a-z0-9-]+$/.test(raw)) return raw
  return '/writing'
}

function safeLocalOrigin(raw: string): string | null {
  if (/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(raw)) return raw
  return null
}

function cleanProfileName(raw: unknown, fallback: string): string {
  if (typeof raw !== 'string') return fallback
  const cleaned = raw
    .replace(/\p{Cc}/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 48)
  return cleaned || fallback
}

function toBase64Url(text: string): string {
  const bytes = new TextEncoder().encode(text)
  let binary = ''
  for (const b of bytes) binary += String.fromCharCode(b)
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function fromBase64Url(b64: string): string | null {
  try {
    const padded = b64.replace(/-/g, '+').replace(/_/g, '/')
    const binary = atob(padded)
    const bytes = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
    return new TextDecoder().decode(bytes)
  } catch {
    return null
  }
}

async function fetchPublicName(login: string): Promise<string> {
  const cached = legacyProfileCache.get(login)
  if (cached) return cached
  try {
    const res = await fetch(`https://api.github.com/users/${encodeURIComponent(login)}`, {
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': 'tomszir.com',
      },
      signal: AbortSignal.timeout(3000),
    })
    if (res.ok) {
      const data = (await res.json()) as { name?: unknown }
      const name = cleanProfileName(data.name, login)
      legacyProfileCache.set(login, name)
      return name
    }
  } catch {}
  return login
}

/** Reads the verified GitHub profile from the signed `HttpOnly` cookie, or `null`. */
export async function readVerifiedGitHubProfile(
  request: Request,
  env: Env,
): Promise<VerifiedGitHubProfile | null> {
  if (!env.HMAC_SECRET) return null
  const url = publicUrl(request)
  const raw = parseCookies(request.headers.get('cookie')).get(cookieName(url))
  if (!raw) return null
  const parts = raw.split('.')

  // Current 2-part cookie: `<base64url(json)>.<sig>`
  if (parts.length === 2) {
    const [b64, sig] = parts
    if (!b64 || !sig) return null
    const expected = (await hmacHex(env.HMAC_SECRET, `gh2:${b64}`)).slice(0, 32)
    if (!timingSafeEqual(sig, expected)) return null
    const decoded = fromBase64Url(b64)
    if (!decoded) return null
    try {
      const parsed = JSON.parse(decoded) as {
        u?: unknown
        n?: unknown
        e?: unknown
      }
      const login = typeof parsed.u === 'string' ? parsed.u : ''
      const exp = Number(parsed.e)
      if (!/^[a-zA-Z0-9-]{1,39}$/.test(login) || !Number.isInteger(exp)) return null
      if (Math.floor(Date.now() / 1000) > exp) return null
      return {
        login,
        name: cleanProfileName(parsed.n, login),
      }
    } catch {
      return null
    }
  }

  // Legacy 3-part cookie: `<login>.<exp>.<sig>`
  if (parts.length === 3) {
    const [login, expRaw, sig] = parts
    const exp = Number(expRaw)
    if (!login || !/^[a-zA-Z0-9-]{1,39}$/.test(login) || !Number.isInteger(exp) || !sig) return null
    if (Math.floor(Date.now() / 1000) > exp) return null
    const expected = (await hmacHex(env.HMAC_SECRET, `gh:${login}:${expRaw}`)).slice(0, 32)
    if (!timingSafeEqual(sig, expected)) return null
    const name = await fetchPublicName(login)
    return { login, name }
  }

  return null
}

/** Reads the verified GitHub `@login` from the signed `HttpOnly` cookie, or `null`. */
export async function readVerifiedGitHub(request: Request, env: Env): Promise<string | null> {
  const profile = await readVerifiedGitHubProfile(request, env)
  return profile ? profile.login : null
}

/** Redirects the reader to GitHub OAuth (zero scopes requested: public profile only). */
export async function startGitHubVerify(request: Request, env: Env): Promise<Response> {
  const url = publicUrl(request)
  const returnPath = safeReturnPath(url.searchParams.get('return'))
  if (!env.GITHUB_CLIENT_ID || !env.GITHUB_CLIENT_SECRET || !env.HMAC_SECRET) {
    return Response.redirect(`${url.origin}${returnPath}?verify=unavailable#signals`, 302)
  }

  const ts = Math.floor(Date.now() / 1000)
  const nonce = randomHex(12)
  // Remember `http://localhost:<port>` across the GitHub redirect (since `wrangler dev` rewrites `request.url`).
  const localOrigin = safeLocalOrigin(url.origin) ?? ''
  const payload = `${ts}.${nonce}.${encodeURIComponent(returnPath)}.${encodeURIComponent(localOrigin)}`
  const sig = (await hmacHex(env.HMAC_SECRET, `gh_state:${payload}`)).slice(0, 32)
  const state = `${payload}.${sig}`

  const redirectUri = `${url.origin}/api/verify/github/callback`
  const auth = new URL('https://github.com/login/oauth/authorize')
  auth.searchParams.set('client_id', env.GITHUB_CLIENT_ID)
  auth.searchParams.set('redirect_uri', redirectUri)
  auth.searchParams.set('state', state)

  return new Response(null, {
    status: 302,
    headers: {
      Location: auth.toString(),
      'Set-Cookie': `${STATE_COOKIE}=${state}; ${cookieFlags(url, 600)}`,
      'Cache-Control': 'no-store',
    },
  })
}

/** Exchanges the OAuth code for the user's public profile and sets a stateless signed cookie. */
export async function finishGitHubVerify(request: Request, env: Env): Promise<Response> {
  const reqUrl = publicUrl(request)
  const code = reqUrl.searchParams.get('code')
  const state = reqUrl.searchParams.get('state')
  const cookieState = parseCookies(request.headers.get('cookie')).get(STATE_COOKIE)

  if (
    !code ||
    !state ||
    !cookieState ||
    !env.HMAC_SECRET ||
    !env.GITHUB_CLIENT_ID ||
    !env.GITHUB_CLIENT_SECRET ||
    !timingSafeEqual(state, cookieState)
  ) {
    return Response.redirect(`${reqUrl.origin}/writing`, 302)
  }

  const parts = state.split('.')
  if (parts.length !== 5) return Response.redirect(`${reqUrl.origin}/writing`, 302)
  const [tsRaw, nonce, encodedReturn, encodedLocalOrigin, sig] = parts
  const ts = Number(tsRaw)
  const now = Math.floor(Date.now() / 1000)
  if (
    !Number.isInteger(ts) ||
    now - ts > 600 ||
    !nonce ||
    !encodedReturn ||
    encodedLocalOrigin === undefined ||
    !sig
  ) {
    return Response.redirect(`${reqUrl.origin}/writing`, 302)
  }

  const payload = `${tsRaw}.${nonce}.${encodedReturn}.${encodedLocalOrigin}`
  const expected = (await hmacHex(env.HMAC_SECRET, `gh_state:${payload}`)).slice(0, 32)
  if (!timingSafeEqual(sig, expected)) {
    return Response.redirect(`${reqUrl.origin}/writing`, 302)
  }

  const restoredLocal =
    reqUrl.protocol === 'http:' ? safeLocalOrigin(decodeURIComponent(encodedLocalOrigin)) : null
  const origin = restoredLocal ?? reqUrl.origin
  const url = new URL(`${origin}${reqUrl.pathname}`)
  const returnPath = safeReturnPath(decodeURIComponent(encodedReturn))

  try {
    const tokenRes = await fetch('https://github.com/login/oauth/access_token', {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        'User-Agent': 'tomszir.com',
      },
      body: JSON.stringify({
        client_id: env.GITHUB_CLIENT_ID,
        client_secret: env.GITHUB_CLIENT_SECRET,
        code,
        redirect_uri: `${origin}/api/verify/github/callback`,
      }),
      signal: AbortSignal.timeout(5000),
    })

    const tokenJson = (await tokenRes.json()) as { access_token?: unknown }
    const accessToken = typeof tokenJson.access_token === 'string' ? tokenJson.access_token : ''
    if (!accessToken) {
      return Response.redirect(`${origin}${returnPath}?verify=failed#signals`, 302)
    }

    const userRes = await fetch('https://api.github.com/user', {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: 'application/vnd.github+json',
        'User-Agent': 'tomszir.com',
      },
      signal: AbortSignal.timeout(5000),
    })

    const userJson = (await userRes.json()) as {
      login?: unknown
      name?: unknown
    }
    const login = typeof userJson.login === 'string' ? userJson.login : ''
    if (!/^[a-zA-Z0-9-]{1,39}$/.test(login)) {
      return Response.redirect(`${origin}${returnPath}?verify=failed#signals`, 302)
    }

    const exp = now + THIRTY_DAYS
    const cookiePayload = toBase64Url(
      JSON.stringify({
        u: login,
        n: cleanProfileName(userJson.name, login),
        e: exp,
      }),
    )
    const userSig = (await hmacHex(env.HMAC_SECRET, `gh2:${cookiePayload}`)).slice(0, 32)
    const headers = new Headers({
      Location: `${origin}${returnPath}#signals`,
      'Cache-Control': 'no-store',
    })
    headers.append(
      'Set-Cookie',
      `${cookieName(url)}=${cookiePayload}.${userSig}; ${cookieFlags(url, THIRTY_DAYS)}`,
    )
    headers.append('Set-Cookie', `${STATE_COOKIE}=; ${cookieFlags(url, 0)}`)
    return new Response(null, { status: 302, headers })
  } catch {
    return Response.redirect(`${origin}${returnPath}?verify=failed#signals`, 302)
  }
}

export function clearGitHubVerify(request: Request): Response {
  const url = publicUrl(request)
  return new Response(JSON.stringify({ ok: true }), {
    status: 200,
    headers: {
      'Content-Type': 'application/json',
      'Set-Cookie': `${cookieName(url)}=; ${cookieFlags(url, 0)}`,
      'Cache-Control': 'no-store',
    },
  })
}
