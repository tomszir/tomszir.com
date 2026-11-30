/**
 * Signals, threaded notes + inline replies, WebCrypto proof-of-work, and post/product engagement
 * telemetry (`read`, `try`, `install`). Loaded by `Signals.astro`.
 */
import styles from './signals.css'

const sheet = new CSSStyleSheet()
sheet.replaceSync(styles)
document.adoptedStyleSheets.push(sheet)

interface NoteItem {
  id: number
  parentId: number | null
  sectionSlug: string
  sectionTitle: string
  authorName: string
  authorUrl: string
  githubLogin: string
  body: string
  distanceKm: number | null
  createdAt: number
}

interface SignalsState {
  configured: boolean
  total: number
  senders: number
  furthestKm: number | null
  viewerCount: number
  sections: Record<string, number>
  viewerSections: Record<string, number>
  notes: NoteItem[]
  viewer: {
    github: string | null
    githubName?: string | null
    githubEnabled: boolean
  }
  token: string
}

interface ComposerRefs {
  panel: HTMLElement
  form: HTMLFormElement | null
  drawer: HTMLElement | null
  identityGrid: HTMLElement | null
  urlField: HTMLElement | null
  nameInput: HTMLInputElement | null
  urlInput: HTMLInputElement | null
  bodyInput: HTMLTextAreaElement | null
  submitBtn: HTMLButtonElement | null
  submitLabel: HTMLElement | null
  submitIcon: HTMLElement | null
  submitSpinner: HTMLElement | null
  verifyBox: HTMLElement | null
  verifyLink: HTMLAnchorElement | null
  verifiedChip: HTMLElement | null
  verifiedLogin: HTMLElement | null
  verifyLogout: HTMLButtonElement | null
}

const MAX_SIGNALS = 5
const HOLD_STEP_MS = 180
const TOAST_MS = 3400
const DRAFT_KEY_PREFIX = 'signals-draft:'
const RATELIMIT_KEY = 'signals-ratelimit-until'
const OWNER_GITHUB = 'tomszir'

function sendEvent(type: 'read' | 'try' | 'install') {
  try {
    const body = JSON.stringify({ t: type, p: location.pathname })
    if (navigator.sendBeacon) {
      navigator.sendBeacon('/api/event', body)
    } else {
      void fetch('/api/event', { method: 'POST', body, keepalive: true })
    }
  } catch {}
}

/** Tracks when a reader spends >=25s and scrolls to the bottom of `.prose`, plus demo/install clicks. */
function wireEngagementTelemetry() {
  const prose = document.querySelector<HTMLElement>('.prose')
  if (prose) {
    const startedAt = Date.now()
    let sentRead = false
    const onScroll = () => {
      if (sentRead) return
      const bottom = prose.getBoundingClientRect().bottom
      if (bottom <= innerHeight + 48 && Date.now() - startedAt >= 25_000) {
        sentRead = true
        removeEventListener('scroll', onScroll)
        sendEvent('read')
      }
    }
    addEventListener('scroll', onScroll, { passive: true })
  }

  for (const tryBtn of document.querySelectorAll<HTMLElement>('[data-try]')) {
    tryBtn.addEventListener('click', () => sendEvent('try'), { once: true })
  }
  for (const installLink of document.querySelectorAll<HTMLElement>('[data-install]')) {
    installLink.addEventListener('click', () => sendEvent('install'), { once: true })
  }
}

wireEngagementTelemetry()

/** Solves `SHA-256("${token}:${nonce}")` with 16 leading zero bits (`0000` hex prefix). */
async function solveProofOfWork(token: string): Promise<string> {
  const enc = new TextEncoder()
  for (let n = 0; n < 5_000_000; n++) {
    const candidate = n.toString(36)
    const digest = await crypto.subtle.digest('SHA-256', enc.encode(`${token}:${candidate}`))
    const bytes = new Uint8Array(digest)
    if (bytes[0] === 0 && bytes[1] === 0) return candidate
  }
  return '0'
}

function formatDate(unixSec: number): string {
  return new Intl.DateTimeFormat('en-GB', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    timeZone: 'Europe/Riga',
  }).format(new Date(unixSec * 1000))
}

function formatDistance(km: number | null): string {
  if (km === null) return ''
  if (km === 0) return 'Riga'
  return `${km.toLocaleString('en-US')} km from Riga`
}

function formatCooldown(sec: number): string {
  const s = Math.max(1, Math.ceil(sec))
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  const rem = s % 60
  return `${m}:${String(rem).padStart(2, '0')}`
}

function collectComposerRefs(panel: HTMLElement): ComposerRefs {
  return {
    panel,
    form: panel.querySelector<HTMLFormElement>('[data-note-form]'),
    drawer: panel.querySelector<HTMLElement>('[data-note-drawer]'),
    identityGrid: panel.querySelector<HTMLElement>('[data-note-identity]'),
    urlField: panel.querySelector<HTMLElement>('[data-url-field]'),
    nameInput: panel.querySelector<HTMLInputElement>('[data-note-name]'),
    urlInput: panel.querySelector<HTMLInputElement>('[data-note-url]'),
    bodyInput: panel.querySelector<HTMLTextAreaElement>('[data-note-body]'),
    submitBtn: panel.querySelector<HTMLButtonElement>('[data-note-submit]'),
    submitLabel: panel.querySelector<HTMLElement>('[data-submit-label]'),
    submitIcon: panel.querySelector<HTMLElement>('[data-submit-icon]'),
    submitSpinner: panel.querySelector<HTMLElement>('[data-submit-spinner]'),
    verifyBox: panel.querySelector<HTMLElement>('[data-verify-box]'),
    verifyLink: panel.querySelector<HTMLAnchorElement>('[data-verify-link]'),
    verifiedChip: panel.querySelector<HTMLElement>('[data-verified-chip]'),
    verifiedLogin: panel.querySelector<HTMLElement>('[data-verified-login]'),
    verifyLogout: panel.querySelector<HTMLButtonElement>('[data-verify-logout]'),
  }
}

async function mountSignals(root: HTMLElement) {
  const postKey = root.dataset.signals
  if (!postKey) return

  let state: SignalsState
  try {
    const res = await fetch(`/api/signals?post=${encodeURIComponent(postKey)}`, {
      headers: { Accept: 'application/json' },
    })
    if (!res.ok) return
    state = (await res.json()) as SignalsState
  } catch {
    return
  }

  if (!state.configured) return

  // Shared toast element for feedback without shifting composer rows.
  const toast = document.createElement('p')
  toast.className = 'signals-toast'
  toast.setAttribute('role', 'status')
  toast.setAttribute('aria-live', 'polite')
  document.body.append(toast)
  let toastTimer: number | undefined

  const showToast = (msg: string, isError = false) => {
    toast.textContent = msg
    if (isError) toast.dataset.error = ''
    else delete toast.dataset.error
    toast.dataset.on = ''
    window.clearTimeout(toastTimer)
    toastTimer = window.setTimeout(() => delete toast.dataset.on, TOAST_MS)
  }

  const iconTpl = root.querySelector<HTMLTemplateElement>('[data-signals-icons]')
  const cloneIcon = (name: string): Node | null => {
    const found = iconTpl?.content.querySelector(`[data-icon="${name}"] .icon`)
    return found ? found.cloneNode(true) : null
  }

  const signalBtn = root.querySelector<HTMLButtonElement>('[data-signal-btn]')
  const signalFill = root.querySelector<HTMLElement>('[data-signal-fill]')
  const readout = root.querySelector<HTMLElement>('[data-signal-readout]')
  const pips = [...root.querySelectorAll<HTMLElement>('[data-signal-pips] span')]
  const notesThread = root.querySelector<HTMLElement>('[data-notes-thread]')
  const notesCount = root.querySelector<HTMLElement>('[data-notes-count]')
  const notesList = root.querySelector<HTMLOListElement>('[data-notes-list]')
  const topPanel = root.querySelector<HTMLElement>('[data-note-panel]')
  if (!topPanel) return

  // Clone a separate inline reply composer BEFORE binding listeners so `#leave-note` never moves.
  const replyPanel = topPanel.cloneNode(true) as HTMLElement
  replyPanel.removeAttribute('id')
  replyPanel.removeAttribute('data-collapsed')
  replyPanel.querySelector('[data-section-field]')?.remove()
  const replyHeadingIcon = replyPanel.querySelector<HTMLElement>('[data-heading-icon]')
  if (replyHeadingIcon) replyHeadingIcon.hidden = false
  const replyHeadingText = replyPanel.querySelector<HTMLElement>('[data-note-heading-text]')
  const replyCancel = replyPanel.querySelector<HTMLButtonElement>('[data-reply-cancel]')
  if (replyCancel) replyCancel.hidden = false

  const topComposer = collectComposerRefs(topPanel)
  const replyComposer = collectComposerRefs(replyPanel)
  if (replyComposer.drawer) {
    replyComposer.drawer.removeAttribute('inert')
    replyComposer.drawer.dataset.settled = ''
  }
  const allComposers = [topComposer, replyComposer]

  // Pass exact local origin on `http://` dev links so `wrangler dev` never falls back to `tomszir.com`
  // when a browser strips `Referer`.
  if (location.protocol === 'http:') {
    for (const comp of allComposers) {
      if (comp.verifyLink) {
        const u = new URL(comp.verifyLink.href, location.origin)
        u.searchParams.set('local_origin', location.origin)
        comp.verifyLink.href = `${u.pathname}${u.search}`
      }
    }
  }

  const sectionInput = topPanel.querySelector<HTMLInputElement>('[data-note-section]')
  const sectionPicker = topPanel.querySelector<HTMLDetailsElement>('[data-section-picker]')
  const sectionCurrent = topPanel.querySelector<HTMLElement>('[data-section-current]')
  const sectionOptions = [...topPanel.querySelectorAll<HTMLButtonElement>('[data-section-option]')]

  const replySlot = document.createElement('li')
  replySlot.className = 'note-composer-slot'
  replySlot.append(replyPanel)

  let token = state.token
  let total = state.total
  let furthestKm = state.furthestKm
  let viewerCount = state.viewerCount
  let githubUser = state.viewer.github
  let githubName = state.viewer.githubName ?? null
  let replyParentId: number | null = null
  let isSending = false
  let rateLimitedUntil = 0
  let cooldownTimer: number | undefined
  const notes: NoteItem[] = [...state.notes]

  let settleTimer: number | undefined
  const expandTopComposer = () => {
    if (!('collapsed' in topPanel.dataset)) return
    delete topPanel.dataset.collapsed
    topComposer.drawer?.removeAttribute('inert')
    window.clearTimeout(settleTimer)
    settleTimer = window.setTimeout(() => {
      if (!('collapsed' in topPanel.dataset) && topComposer.drawer) {
        topComposer.drawer.dataset.settled = ''
      }
    }, 400)
  }

  const collapseTopComposerIfEmpty = () => {
    if (isSending || githubUser) return
    if (topComposer.bodyInput?.value.trim()) return
    if (sectionPicker?.open) return
    if (sectionInput?.value) setSection('')
    window.clearTimeout(settleTimer)
    if (topComposer.drawer) {
      delete topComposer.drawer.dataset.settled
      topComposer.drawer.setAttribute('inert', '')
    }
    topPanel.dataset.collapsed = ''
  }

  topPanel.addEventListener('focusin', expandTopComposer)
  topPanel.addEventListener('pointerdown', expandTopComposer)
  addEventListener('pointerdown', (event) => {
    const target = event.target as Element | null
    if (target?.closest('.section-note-btn')) return
    if (!('collapsed' in topPanel.dataset) && !topPanel.contains(target)) {
      collapseTopComposerIfEmpty()
    }
  })
  topPanel.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && !sectionPicker?.open && !topComposer.bodyInput?.value.trim()) {
      collapseTopComposerIfEmpty()
      ;(document.activeElement as HTMLElement | null)?.blur()
    }
  })

  const syncComposerState = () => {
    const remainingSec = (rateLimitedUntil - Date.now()) / 1000
    const locked = remainingSec > 0 && githubUser?.toLowerCase() !== OWNER_GITHUB
    for (const comp of allComposers) {
      if (!comp.submitBtn) continue
      comp.submitBtn.disabled = isSending || locked
      if (comp.submitLabel) {
        comp.submitLabel.textContent = locked ? `Wait ${formatCooldown(remainingSec)}` : 'Send'
      }
    }
    if (!locked && cooldownTimer !== undefined) {
      window.clearInterval(cooldownTimer)
      cooldownTimer = undefined
      try {
        sessionStorage.removeItem(RATELIMIT_KEY)
      } catch {}
    }
  }

  const startRateLimitLock = (retryAfterSec: number) => {
    rateLimitedUntil = Date.now() + Math.max(1, retryAfterSec) * 1000
    try {
      sessionStorage.setItem(RATELIMIT_KEY, String(rateLimitedUntil))
    } catch {}
    syncComposerState()
    if (cooldownTimer === undefined) {
      cooldownTimer = window.setInterval(syncComposerState, 1000)
    }
  }

  try {
    const storedUntil = Number(sessionStorage.getItem(RATELIMIT_KEY) ?? '0')
    if (storedUntil > Date.now()) {
      startRateLimitLock((storedUntil - Date.now()) / 1000)
    }
  } catch {}

  const setSending = (comp: ComposerRefs, active: boolean) => {
    isSending = active
    if (comp.submitBtn) {
      if (active) comp.submitBtn.setAttribute('aria-busy', 'true')
      else comp.submitBtn.removeAttribute('aria-busy')
    }
    if (comp.submitIcon) comp.submitIcon.hidden = active
    if (comp.submitSpinner) comp.submitSpinner.hidden = !active
    if (comp.nameInput) comp.nameInput.disabled = active
    if (comp.urlInput) comp.urlInput.disabled = active || !githubUser
    if (comp.bodyInput) comp.bodyInput.disabled = active
    syncComposerState()
  }

  const closeReply = () => {
    replyParentId = null
    const prevList = replySlot.parentElement
    replySlot.remove()
    if (prevList?.classList.contains('note-replies') && prevList.children.length === 0) {
      prevList.hidden = true
    }
  }

  const startReply = (target: NoteItem) => {
    const itemEl = notesList?.querySelector<HTMLLIElement>(`[data-note-id="${target.id}"]`)
    if (!itemEl) return
    const prevList = replySlot.parentElement
    replyParentId = target.id

    if (
      replyComposer.nameInput &&
      !replyComposer.nameInput.value.trim() &&
      topComposer.nameInput?.value.trim()
    ) {
      replyComposer.nameInput.value = topComposer.nameInput.value
    }
    if (
      replyComposer.urlInput &&
      !replyComposer.urlInput.value.trim() &&
      topComposer.urlInput?.value.trim()
    ) {
      replyComposer.urlInput.value = topComposer.urlInput.value
    }

    if (itemEl.dataset.depth === '2') {
      itemEl.after(replySlot)
    } else {
      let childReplies = itemEl.querySelector<HTMLOListElement>(':scope > .note-replies')
      if (!childReplies) {
        childReplies = document.createElement('ol')
        childReplies.className = 'note-replies'
        itemEl.append(childReplies)
      }
      childReplies.hidden = false
      childReplies.append(replySlot)
    }

    if (
      prevList &&
      prevList !== replySlot.parentElement &&
      prevList.classList.contains('note-replies') &&
      prevList.children.length === 0
    ) {
      prevList.hidden = true
    }

    if (replyHeadingText) replyHeadingText.textContent = `Reply to ${target.authorName}`
    if (replyComposer.bodyInput) {
      replyComposer.bodyInput.placeholder = `Write a reply to ${target.authorName}…`
      replyComposer.bodyInput.focus({ preventScroll: true })
    }
    replyPanel.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
  }

  replyCancel?.addEventListener('click', closeReply)
  replyPanel.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && replyParentId !== null) closeReply()
  })

  const renderSummary = (popIndex = -1) => {
    for (let i = 0; i < pips.length; i++) {
      const pip = pips[i]
      if (!pip) continue
      if (i < viewerCount) pip.dataset.lit = ''
      else delete pip.dataset.lit
      if (i === popIndex) {
        pip.dataset.pop = ''
        window.setTimeout(() => delete pip.dataset.pop, 200)
      }
    }

    if (signalFill) {
      signalFill.style.setProperty('--hold', String(viewerCount / MAX_SIGNALS))
    }

    if (signalBtn) {
      signalBtn.disabled = viewerCount >= MAX_SIGNALS
    }

    if (readout) {
      if (total === 0) {
        delete readout.dataset.hasSignals
        readout.textContent = 'Anonymous · no cookies'
      } else {
        readout.dataset.hasSignals = ''
        const noun = total === 1 ? '1 signal' : `${total.toLocaleString('en-US')} signals`
        const dist =
          furthestKm === null
            ? ''
            : furthestKm === 0
              ? ' · Riga'
              : ` · furthest ${furthestKm.toLocaleString('en-US')} km from Riga`
        readout.textContent = `${noun}${dist}`
      }
    }
  }

  let selectedSectionTitle = ''
  const setSection = (slug: string) => {
    if (sectionInput) sectionInput.value = slug
    let label = 'Whole page'
    for (const opt of sectionOptions) {
      const optSlug = opt.dataset.sectionOption ?? ''
      if (optSlug === slug) {
        opt.setAttribute('aria-current', 'true')
        label = opt.querySelector('span')?.textContent?.trim() ?? 'Whole page'
      } else {
        opt.removeAttribute('aria-current')
      }
    }
    selectedSectionTitle = slug ? label : ''
    if (sectionCurrent) sectionCurrent.textContent = label
    if (slug) expandTopComposer()
  }

  if (sectionPicker) {
    addEventListener('click', (event) => {
      if (sectionPicker.open && !sectionPicker.contains(event.target as Node)) {
        sectionPicker.open = false
      }
    })
    sectionPicker.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && sectionPicker.open) {
        sectionPicker.open = false
        sectionPicker.querySelector('summary')?.focus()
      }
    })
    for (const opt of sectionOptions) {
      opt.addEventListener('click', () => {
        setSection(opt.dataset.sectionOption ?? '')
        sectionPicker.open = false
        sectionPicker.querySelector('summary')?.focus()
      })
    }
  }

  // Always-visible subtle comment button beside each `.prose h2[id]`, plus On-this-page TOC counts.
  const sectionButtons = new Map<
    string,
    { btn: HTMLButtonElement; countEl: HTMLElement; headingText: string }
  >()
  for (const h2 of document.querySelectorAll<HTMLHeadingElement>('.prose h2[id]')) {
    const slug = h2.id
    if (!slug) continue
    const h2Text = h2.textContent?.trim() ?? slug
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = 'section-note-btn'
    const commentIcon = cloneIcon('comment')
    if (commentIcon) btn.append(commentIcon)
    const countSpan = document.createElement('span')
    btn.append(countSpan)
    h2.append(btn)
    sectionButtons.set(slug, { btn, countEl: countSpan, headingText: h2Text })

    btn.addEventListener('click', () => {
      setSection(slug)
      expandTopComposer()
      topPanel.scrollIntoView({ behavior: 'smooth', block: 'center' })
      topComposer.bodyInput?.focus({ preventScroll: true })
    })
  }

  const tocLinks = [...document.querySelectorAll<HTMLAnchorElement>('.contents a[href^="#"]')]
  const renderSectionCounts = () => {
    const countsBySection = new Map<string, number>()
    for (const n of notes) {
      if (n.sectionSlug) {
        countsBySection.set(n.sectionSlug, (countsBySection.get(n.sectionSlug) ?? 0) + 1)
      }
    }

    for (const [slug, { btn, countEl, headingText: h2Text }] of sectionButtons) {
      const cnt = countsBySection.get(slug) ?? 0
      countEl.textContent = cnt > 0 ? String(cnt) : ''
      countEl.hidden = cnt === 0
      btn.title =
        cnt > 0
          ? `${cnt} ${cnt === 1 ? 'note' : 'notes'} on "${h2Text}", leave a note`
          : `Leave a note on "${h2Text}"`
      btn.setAttribute('aria-label', btn.title)
      if (cnt > 0) btn.dataset.hasNotes = ''
      else delete btn.dataset.hasNotes
    }

    for (const tocLink of tocLinks) {
      const slug = decodeURIComponent(tocLink.hash.slice(1))
      const cnt = countsBySection.get(slug) ?? 0
      let badge = tocLink.querySelector<HTMLElement>('.contents-count')
      if (cnt > 0) {
        if (!badge) {
          badge = document.createElement('span')
          badge.className = 'contents-count'
          tocLink.append(badge)
        }
        badge.textContent = String(cnt)
        badge.title = cnt === 1 ? '1 note on this section' : `${cnt} notes on this section`
      } else if (badge) {
        badge.remove()
      }
    }
  }

  // Tactile tap-or-hold interaction on the primary signal button.
  if (signalBtn) {
    let pendingAdd = 0
    let flushTimer: number | undefined
    let holdTimer: number | undefined

    const flushSignals = async () => {
      const add = pendingAdd
      pendingAdd = 0
      if (add <= 0) return
      try {
        const res = await fetch('/api/signals', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ post: postKey, add }),
        })
        if (res.status === 429) {
          showToast('Slow down a moment.', true)
          return
        }
        if (res.ok) {
          const updated = (await res.json()) as SignalsState
          total = updated.total
          furthestKm = updated.furthestKm
          viewerCount = updated.viewerCount
          renderSummary()
        }
      } catch {}
    }

    const stepSignal = () => {
      if (viewerCount >= MAX_SIGNALS) {
        window.clearInterval(holdTimer)
        holdTimer = undefined
        return
      }
      const nextIdx = viewerCount
      viewerCount += 1
      total += 1
      pendingAdd += 1
      renderSummary(nextIdx)
      window.clearTimeout(flushTimer)
      flushTimer = window.setTimeout(flushSignals, 380)
    }

    const stopHold = () => {
      if (holdTimer !== undefined) {
        window.clearInterval(holdTimer)
        holdTimer = undefined
      }
    }

    signalBtn.addEventListener('pointerdown', (event) => {
      if (event.button !== 0 || viewerCount >= MAX_SIGNALS) return
      stepSignal()
      stopHold()
      holdTimer = window.setInterval(stepSignal, HOLD_STEP_MS)
    })
    signalBtn.addEventListener('pointerup', stopHold)
    signalBtn.addEventListener('pointercancel', stopHold)
    signalBtn.addEventListener('pointerleave', stopHold)
    signalBtn.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault()
        stepSignal()
      }
    })
  }

  const buildNoteCard = (
    note: NoteItem,
    isReply: boolean,
    flattenedParentAuthor?: string,
  ): HTMLElement => {
    const card = document.createElement('div')
    card.className = isReply ? 'panel note-card is-reply' : 'panel note-card'

    // Top row: who & when.
    const head = document.createElement('div')
    head.className = 'note-head meta muted'

    const profileHref = note.githubLogin ? note.authorUrl : ''
    if (profileHref) {
      const a = document.createElement('a')
      a.className = 'note-author'
      a.href = profileHref
      a.rel = 'nofollow noopener'
      a.textContent = note.authorName
      head.append(a)
    } else {
      const span = document.createElement('span')
      span.className = 'note-author'
      span.textContent = note.authorName
      head.append(span)
    }

    if (note.githubLogin) {
      const badge = document.createElement('span')
      badge.className = 'note-badge'
      badge.title = `Verified GitHub @${note.githubLogin}`
      const ghIcon = cloneIcon('github')
      if (ghIcon) badge.append(ghIcon)
      const handle = document.createElement('span')
      handle.textContent = `@${note.githubLogin}`
      badge.append(handle)
      head.append(badge)

      if (note.githubLogin.toLowerCase() === OWNER_GITHUB) {
        const owner = document.createElement('span')
        owner.className = 'note-owner'
        owner.textContent = 'Author'
        head.append(owner)
      }
    }

    if (flattenedParentAuthor) {
      const toSpan = document.createElement('span')
      toSpan.textContent = `→ ${flattenedParentAuthor}`
      head.append(toSpan)
    }

    const time = document.createElement('time')
    time.className = 'note-time'
    time.dateTime = new Date(note.createdAt * 1000).toISOString()
    time.textContent = formatDate(note.createdAt)
    head.append(time)

    // Middle: note prose.
    const bodyWrap = document.createElement('div')
    bodyWrap.className = 'note-body'
    for (const para of note.body.split(/\n{2,}/)) {
      const p = document.createElement('p')
      p.textContent = para
      bodyWrap.append(p)
    }

    // Bottom row: quiet section/distance context on left, actions on right.
    const foot = document.createElement('div')
    foot.className = 'note-foot meta muted'

    const hasSection = !isReply && Boolean(note.sectionSlug && note.sectionTitle)
    const dist = formatDistance(note.distanceKm)
    if (hasSection || dist) {
      const context = document.createElement('span')
      context.className = 'note-context'

      if (hasSection) {
        const anchor = document.createElement('a')
        anchor.className = 'note-anchor'
        anchor.href = `#${note.sectionSlug}`
        const commentIcon = cloneIcon('comment')
        if (commentIcon) anchor.append(commentIcon)
        const label = document.createElement('span')
        label.textContent = note.sectionTitle
        anchor.append(label)
        context.append(anchor)
      }

      if (dist) {
        if (hasSection) {
          const sep = document.createElement('span')
          sep.textContent = '·'
          context.append(sep)
        }
        const distSpan = document.createElement('span')
        distSpan.textContent = dist
        context.append(distSpan)
      }

      foot.append(context)
    }

    const actionsWrap = document.createElement('span')
    actionsWrap.className = 'note-foot-actions'

    if (githubUser?.toLowerCase() === OWNER_GITHUB) {
      const delBtn = document.createElement('button')
      delBtn.type = 'button'
      delBtn.className = 'note-delete-btn'
      const xIcon = cloneIcon('x')
      if (xIcon) delBtn.append(xIcon)
      const delText = document.createElement('span')
      delText.textContent = 'Delete'
      delBtn.append(delText)

      let confirmTimer: number | undefined
      delBtn.addEventListener('click', async () => {
        if (!('confirm' in delBtn.dataset)) {
          delBtn.dataset.confirm = ''
          delText.textContent = 'Confirm?'
          confirmTimer = window.setTimeout(() => {
            delete delBtn.dataset.confirm
            delText.textContent = 'Delete'
          }, 2500)
          return
        }
        window.clearTimeout(confirmTimer)
        delBtn.disabled = true
        try {
          const res = await fetch('/api/notes/delete', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ id: note.id }),
          })
          if (res.ok) {
            const removedIds = new Set<number>([note.id])
            let grew = true
            while (grew) {
              grew = false
              for (const item of notes) {
                if (
                  item.parentId !== null &&
                  removedIds.has(item.parentId) &&
                  !removedIds.has(item.id)
                ) {
                  removedIds.add(item.id)
                  grew = true
                }
              }
            }
            if (replyParentId !== null && removedIds.has(replyParentId)) closeReply()
            for (let i = notes.length - 1; i >= 0; i--) {
              const item = notes[i]
              if (item && removedIds.has(item.id)) notes.splice(i, 1)
            }
            renderAllThreads()
            renderSectionCounts()
            showToast('Note deleted.')
            return
          }
        } catch {}
        delBtn.disabled = false
        delete delBtn.dataset.confirm
        delText.textContent = 'Delete'
        showToast('Could not delete note.', true)
      })
      actionsWrap.append(delBtn)
    }

    const replyBtn = document.createElement('button')
    replyBtn.type = 'button'
    replyBtn.className = 'note-reply-btn'
    const replyIcon = cloneIcon('reply')
    if (replyIcon) replyBtn.append(replyIcon)
    const replyText = document.createElement('span')
    replyText.textContent = 'Reply'
    replyBtn.append(replyText)
    replyBtn.addEventListener('click', () => startReply(note))
    actionsWrap.append(replyBtn)

    foot.append(actionsWrap)

    card.append(head, bodyWrap, foot)
    return card
  }

  const renderAllThreads = () => {
    if (!notesList) return
    replySlot.remove()

    const byId = new Map<number, NoteItem>(notes.map((n) => [n.id, n]))
    const childrenByParent = new Map<number, NoteItem[]>()
    const roots: NoteItem[] = []

    for (const n of notes) {
      if (n.parentId === null || !byId.has(n.parentId)) {
        roots.push(n)
      } else {
        const list = childrenByParent.get(n.parentId) ?? []
        list.push(n)
        childrenByParent.set(n.parentId, list)
      }
    }

    roots.sort((a, b) => a.createdAt - b.createdAt || a.id - b.id)
    for (const list of childrenByParent.values()) {
      list.sort((a, b) => a.createdAt - b.createdAt || a.id - b.id)
    }

    const collectLevel2 = (level1Id: number): NoteItem[] => {
      const out: NoteItem[] = []
      const walk = (parentId: number) => {
        for (const child of childrenByParent.get(parentId) ?? []) {
          out.push(child)
          walk(child.id)
        }
      }
      walk(level1Id)
      out.sort((a, b) => a.createdAt - b.createdAt || a.id - b.id)
      return out
    }

    const makeItem = (
      note: NoteItem,
      depth: 0 | 1 | 2,
      flattenedParentAuthor?: string,
    ): HTMLLIElement => {
      const li = document.createElement('li')
      li.className = 'note-item'
      li.dataset.noteId = String(note.id)
      li.dataset.depth = String(depth)
      li.append(buildNoteCard(note, depth > 0, flattenedParentAuthor))
      return li
    }

    notesList.replaceChildren()
    for (const rootNote of roots) {
      const rootItem = makeItem(rootNote, 0)
      const level1 = childrenByParent.get(rootNote.id) ?? []
      if (level1.length > 0) {
        const level1List = document.createElement('ol')
        level1List.className = 'note-replies'
        for (const r1 of level1) {
          const r1Item = makeItem(r1, 1)
          const level2 = collectLevel2(r1.id)
          if (level2.length > 0) {
            const level2List = document.createElement('ol')
            level2List.className = 'note-replies'
            for (const r2 of level2) {
              const directParent = r2.parentId !== null ? byId.get(r2.parentId) : undefined
              const flattenedTo =
                directParent && directParent.id !== r1.id ? directParent.authorName : undefined
              level2List.append(makeItem(r2, 2, flattenedTo))
            }
            r1Item.append(level2List)
          }
          level1List.append(r1Item)
        }
        rootItem.append(level1List)
      }
      notesList.append(rootItem)
    }

    if (notesThread) notesThread.hidden = roots.length === 0
    if (notesCount) {
      notesCount.textContent = notes.length === 1 ? '1 note' : `${notes.length} notes`
    }
  }

  renderAllThreads()

  const renderIdentity = () => {
    const oauthAvailable = state.viewer.githubEnabled || Boolean(githubUser)
    for (const comp of allComposers) {
      if (comp.urlField) comp.urlField.hidden = !oauthAvailable
      if (comp.identityGrid) {
        if (oauthAvailable) delete comp.identityGrid.dataset.noUrl
        else comp.identityGrid.dataset.noUrl = ''
      }

      if (githubUser) {
        if (comp.urlInput) {
          comp.urlInput.disabled = isSending
          comp.urlInput.removeAttribute('tabindex')
          comp.urlInput.placeholder = 'https://…'
          if (!comp.urlInput.value.trim()) {
            comp.urlInput.value = `https://github.com/${githubUser}`
          }
        }
        const fillName = githubName || githubUser
        if (
          comp.nameInput &&
          (!comp.nameInput.value.trim() || comp.nameInput.value.trim() === githubUser)
        ) {
          comp.nameInput.value = fillName
        }
      } else {
        if (comp.urlInput) {
          comp.urlInput.disabled = true
          comp.urlInput.tabIndex = -1
          comp.urlInput.value = ''
          comp.urlInput.placeholder = 'Verify @github to add a link'
        }
      }

      if (!comp.verifyBox) continue
      if (!oauthAvailable) {
        comp.verifyBox.hidden = true
        continue
      }
      comp.verifyBox.hidden = false
      if (githubUser) {
        if (comp.verifyLink) comp.verifyLink.hidden = true
        if (comp.verifiedChip) comp.verifiedChip.hidden = false
        if (comp.verifiedLogin) comp.verifiedLogin.textContent = `@${githubUser}`
      } else {
        if (comp.verifyLink) comp.verifyLink.hidden = false
        if (comp.verifiedChip) comp.verifiedChip.hidden = true
      }
    }
    if (githubUser) expandTopComposer()
    syncComposerState()
  }

  const draftKey = `${DRAFT_KEY_PREFIX}${postKey}`
  try {
    const saved = sessionStorage.getItem(draftKey)
    if (saved) {
      const parsed = JSON.parse(saved) as {
        name?: string
        url?: string
        section?: string
        replyToId?: number | null
        body?: string
      }
      const targetComp = parsed.replyToId ? replyComposer : topComposer
      if (!parsed.replyToId) expandTopComposer()
      if (targetComp.nameInput && parsed.name) targetComp.nameInput.value = parsed.name
      if (targetComp.urlInput && parsed.url) targetComp.urlInput.value = parsed.url
      if (parsed.section) setSection(parsed.section)
      if (targetComp.bodyInput && parsed.body) targetComp.bodyInput.value = parsed.body
      if (parsed.replyToId) {
        const target = notes.find((n) => n.id === parsed.replyToId)
        if (target) startReply(target)
      }
      sessionStorage.removeItem(draftKey)
    }
  } catch {}

  for (const [isReplyComp, comp] of [
    [false, topComposer],
    [true, replyComposer],
  ] as const) {
    comp.verifyLink?.addEventListener('click', () => {
      try {
        sessionStorage.setItem(
          draftKey,
          JSON.stringify({
            name: comp.nameInput?.value ?? '',
            url: comp.urlInput?.value ?? '',
            section: isReplyComp ? '' : (sectionInput?.value ?? ''),
            replyToId: isReplyComp ? replyParentId : null,
            body: comp.bodyInput?.value ?? '',
          }),
        )
      } catch {}
    })

    comp.verifyLogout?.addEventListener('click', async () => {
      try {
        await fetch('/api/verify/logout', { method: 'POST' })
      } catch {}
      const prevName = githubName || githubUser
      const prevLogin = githubUser
      for (const c of allComposers) {
        if (
          c.nameInput &&
          (c.nameInput.value.trim() === prevName || c.nameInput.value.trim() === prevLogin)
        ) {
          c.nameInput.value = ''
        }
        if (c.urlInput) c.urlInput.value = ''
      }
      githubUser = null
      githubName = null
      renderIdentity()
      collapseTopComposerIfEmpty()
      renderAllThreads()
    })

    comp.form?.addEventListener('submit', async (event) => {
      event.preventDefault()
      if (!comp.submitBtn || comp.submitBtn.disabled || isSending) return
      if (!isReplyComp) expandTopComposer()

      const name = comp.nameInput?.value.trim() ?? ''
      const url = githubUser ? (comp.urlInput?.value.trim() ?? '') : ''
      const body = comp.bodyInput?.value.trim() ?? ''
      const activeParentId = isReplyComp ? replyParentId : null
      const sectionSlug = activeParentId ? '' : (sectionInput?.value ?? '')
      const sectionTitle = sectionSlug ? selectedSectionTitle : ''
      const honeypot =
        comp.form?.querySelector<HTMLInputElement>('input[name="company"]')?.value.trim() ?? ''

      if (body.length < 2) {
        showToast('Write a note first.', true)
        comp.bodyInput?.focus()
        return
      }
      if (!githubUser && /https?:\/\//i.test(body)) {
        showToast('Verify @github to include links.', true)
        comp.bodyInput?.focus()
        return
      }
      if (!name && !githubUser) {
        showToast('Add a name first.', true)
        comp.nameInput?.focus()
        return
      }

      setSending(comp, true)

      try {
        const pow = await solveProofOfWork(token)
        const res = await fetch('/api/notes', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            post: postKey,
            parentId: activeParentId,
            sectionSlug,
            sectionTitle,
            name: name || githubUser || '',
            url,
            body,
            token,
            pow,
            company: honeypot,
          }),
        })

        const result = (await res.json()) as {
          ok?: boolean
          status?: 'approved' | 'pending'
          token?: string
          note?: NoteItem | null
          error?: string
          retryAfter?: number
        }

        if (result.token) token = result.token

        if (res.status === 429) {
          const waitSec = typeof result.retryAfter === 'number' ? result.retryAfter : 120
          startRateLimitLock(waitSec)
          showToast(
            `${result.error ?? 'Too many notes recently.'} Wait ${formatCooldown(waitSec)}.`,
            true,
          )
          return
        }

        if (!res.ok || !result.ok) {
          showToast(result.error ?? 'Could not send note. Try again.', true)
          return
        }

        if (comp.bodyInput) comp.bodyInput.value = ''
        if (!isReplyComp) setSection('')

        if (result.status === 'approved' && result.note && notesList) {
          notes.push(result.note)
          closeReply()
          renderAllThreads()
          renderSectionCounts()
          showToast(isReplyComp ? 'Reply posted.' : 'Note posted.')
        } else {
          if (isReplyComp) closeReply()
          showToast('Sent. Held briefly for moderation.')
        }
      } catch {
        showToast('Network error. Try again.', true)
      } finally {
        setSending(comp, false)
        if (!isReplyComp) collapseTopComposerIfEmpty()
      }
    })
  }

  renderSummary()
  renderSectionCounts()
  renderIdentity()
  root.hidden = false
}

const container = document.querySelector<HTMLElement>('[data-signals]')
if (container) void mountSignals(container)
