import { bundleScript } from '../lib/bundle'

/** The image-comparison slider script, loaded by pages that show one. */
export const GET = () => bundleScript('src/scripts/compare.ts')
