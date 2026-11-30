# tomszir.com

My personal site. I wanted something that shows I know what I'm doing without looking like every other portfolio, so it's eight static pages, one stylesheet and one small script, and the build checks its own output before anything goes live.

It's built with [Astro](https://astro.build) and served from Cloudflare Workers static assets. Nothing runs on a server when you load a page.

## How it works

Most of the work happens at build time:

1. `astro build` renders every page to HTML, bundles the CSS and copies the fonts into `dist/`.
2. `scripts/stamp-build.mjs` measures each page, gzipped together with the CSS and JS it loads, and writes the size, the build date and the commit into it. That's where the numbers on the home page and in the footer come from.
3. `scripts/check-dist.mjs` reads every built page and fails if one is missing a `lang`, a title, a description or a single `h1`, if anything loads from another origin, if the home page goes over 14 KB compressed, or if a printed size is more than 0.1 KB off the real one.

The 14 KB budget is roughly what fits in the first round trip of a new connection. The home page is at about 13.6 KB, the Latvian one at 13.9 KB.

Every page works with JavaScript off. The scripts that exist only add to it: the theme set before first paint, the theme toggle, the clock and the sun's elevation over Riga, the moving highlight in lists and the nav, the sticky header, the phone menu and the copy buttons. Page-to-page animation is plain CSS view transitions, not a client-side router.

Fonts and icons live in the repository. Both are pinned by version and checksum and pulled in by a script, and the fonts are cut down to the characters the site uses (ASCII, the Latvian letters and a few symbols), which took them from 75 KB to 48 KB.

## Working on it

You need [mise](https://mise.jdx.dev). It pins Node and pnpm.

```sh
mise install
pnpm install
pnpm dev          # http://localhost:4321
```

Before calling anything done:

```sh
mise run check    # type check, Biome, build, stamp, check-dist
```

GitHub Actions runs the same check on every push and pull request. Cloudflare builds and deploys every push to `main` itself, and since `check-dist` is part of `pnpm build`, a page that breaks a rule fails that build and never goes live.

Also useful:

| Command                        | Does                                                                                   |
| ------------------------------ | -------------------------------------------------------------------------------------- |
| `pnpm fmt`                     | Formats everything with Biome                                                          |
| `pnpm build && pnpm preview`   | The production build, served locally                                                   |
| `mise run icons:vendor`        | Re-vendors the icons from `vendor/icons.lock.json`                                     |
| `mise run fonts:vendor`        | Re-vendors and re-subsets the fonts from `vendor/fonts.lock.json`                      |
| `mise run pigeonhtml:check`    | Fails if the PigeonHTML post's examples are out of date with `../pigeon` (or `PIGEON`) |
| `mise run pigeonhtml:examples` | Regenerates them, and the sanitizer its editor runs, from that checkout                |
| `mise run stats`               | Prints private page views, read-through %, referrers and signal totals from D1         |
| `mise run mod`                 | Lists, approves, holds or deletes reader field notes in D1                             |
| `pnpm run deploy`              | Builds and deploys to Cloudflare (needs `wrangler login`)                              |

The dev server doesn't run the stamp step, so the build numbers show as dashes there. Restart it after renaming a content file or changing the content schema.

## Where things are

| Path                      | What's in it                                                                                                                                      |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/site.ts`             | The facts the pages print: name, roles, experience, links                                                                                         |
| `src/content/writing/`    | Posts, `.md` or `.mdx`                                                                                                                            |
| `src/content/building/`   | One file per product: its facts, in the frontmatter                                                                                               |
| `src/content/write-ups/`  | A product's longer write-up, one file per product id, `draft: true` until done                                                                    |
| `src/content/pigeonhtml/` | The PigeonHTML post's examples, made by Pigeon's own sanitizer (`mise run pigeonhtml:examples`); its editor runs the copy in `vendor/pigeonhtml/` |
| `src/pages/`              | The routes                                                                                                                                        |
| `src/components/`         | Layout pieces, and `write-up/` for the blocks posts can use                                                                                       |
| `src/styles/`             | `tokens.css` (colours, type, spacing), `global.css`, and the code highlighting themes                                                             |
| `src/scripts/`            | The small client scripts                                                                                                                          |
| `scripts/`                | Build checks and the vendoring scripts                                                                                                            |

## Writing a post

Add a file to `src/content/writing/`:

```mdx
---
title: The title
description: One sentence for the list, the feed and search results.
published: 2026-10-30
draft: true
---

import Decision from '../../components/write-up/Decision.astro'

## A section

Text, links and code blocks as usual.

<Decision chosen="What I picked" instead="What I didn't">
  Why.
</Decision>
```

`draft: true` keeps it on the dev server and out of the build. Every `##` heading goes into the contents list on the side. Besides `Decision` there's `Flow`, for a sequence of steps, and `Note`, for an aside.

A character the fonts don't have falls back to the system font. To use a new symbol, add it to `vendor/fonts.lock.json` and run `mise run fonts:vendor`.

## Signals, field notes & private analytics

Static pages still bypass the Worker (`run_worker_first: ["/api/*"]` in `wrangler.jsonc`); `src/worker/index.ts` handles `/api/*` on the same origin and creates its D1 tables automatically on first request.

Cloudflare Workers Builds deploys automatically on every push to `main` (`pnpm build` then `npx wrangler deploy`, provisioning the `tomszir-site` D1 database and `tomszir_events` Analytics Engine dataset from `wrangler.jsonc`—no manual `wrangler deploy` needed):

In the **Cloudflare Dashboard → Workers & Pages → `tomszir-com` → Settings → Variables and Secrets**, add:

- `HMAC_SECRET` _(required — 32+ random characters)_
- `OPENROUTER_API_KEY` _(optional — auto-moderates via `openai/gpt-5-mini`; held for review if unset)_
- `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`, `TELEGRAM_WEBHOOK_SECRET` _(optional — inline Approve / Hold / Delete buttons; webhook registers automatically on first HTTPS boot)_
- `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET` _(optional — stateless `@github` badge; callback URL `https://tomszir.com/api/verify/github/callback`)_

For local testing, run `pnpm build && pnpm wrangler dev` (optionally copying `.dev.vars.example` to `.dev.vars`).

## Licence

The code is MIT. The writing, the product write-ups and my personal details are mine; see [LICENSE](LICENSE). The fonts (OFL-1.1) and icons (ISC and CC0-1.0) keep their own licences, next to them in `src/fonts/LICENSES/` and `src/icons/LICENSES/`.
