import { bundleScript } from '../lib/bundle'

/** Signals, field notes, and post/product telemetry, loaded on writing and product pages. */
export const GET = () => bundleScript('src/scripts/signals.ts')
