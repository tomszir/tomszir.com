/** Minimal Cloudflare Worker runtime bindings used by `/api/*`, typed for strict TS without extra deps. */

export interface D1Meta {
  changes: number
  last_row_id: number
}

export interface D1Result<T = Record<string, unknown>> {
  results: T[]
  success: boolean
  meta: D1Meta
}

export interface D1PreparedStatement {
  bind(...values: unknown[]): D1PreparedStatement
  first<T = Record<string, unknown>>(column?: string): Promise<T | null>
  all<T = Record<string, unknown>>(): Promise<D1Result<T>>
  run(): Promise<D1Result>
}

export interface D1Database {
  prepare(query: string): D1PreparedStatement
  batch<T = Record<string, unknown>>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]>
}

export interface AnalyticsEngineDataPoint {
  blobs?: string[]
  doubles?: number[]
  indexes?: string[]
}

export interface AnalyticsEngineDataset {
  writeDataPoint(event?: AnalyticsEngineDataPoint): void
}

export interface RateLimit {
  limit(options: { key: string }): Promise<{ success: boolean }>
}

export interface ExecutionContext {
  waitUntil(promise: Promise<unknown>): void
}

export interface CfProperties {
  country?: string
  latitude?: string
  longitude?: string
}

export type CfRequest = Request & {
  cf?: CfProperties
}

export interface Env {
  DB?: D1Database
  ANALYTICS?: AnalyticsEngineDataset
  SIGNAL_LIMITER?: RateLimit
  NOTE_LIMITER?: RateLimit
  /** Required secret (32+ random bytes) for HMAC tokens, voter hashes, and moderation links. */
  HMAC_SECRET?: string
  /** OpenRouter API key for cheap LLM comment moderation. */
  OPENROUTER_API_KEY?: string
  /** Defaults to `openai/gpt-5-mini`. */
  OPENROUTER_MODEL?: string
  /** Optional GitHub OAuth app credentials for verified `@login` badges. */
  GITHUB_CLIENT_ID?: string
  GITHUB_CLIENT_SECRET?: string
  /** Optional Telegram bot credentials for instant push alerts with inline Approve/Delete buttons. */
  TELEGRAM_BOT_TOKEN?: string
  TELEGRAM_CHAT_ID?: string
  TELEGRAM_WEBHOOK_SECRET?: string
}
