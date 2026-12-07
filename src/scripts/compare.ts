/**
 * Progressive enhancement for `<Compare>` image comparison blocks
 * (src/components/write-up/Compare.astro). Stacks both images into a wipe slider controlled by
 * pointer drag (mouse or touch) and keyboard arrows. Bundled on its own by `src/pages/compare.js.ts`.
 */
const clamp = (value: number) => Math.min(100, Math.max(0, value))

for (const figure of document.querySelectorAll<HTMLElement>('[data-compare]')) {
  const stage = figure.querySelector<HTMLElement>('[data-stage]')
  const divider = figure.querySelector<HTMLElement>('.compare-divider')
  const handle = figure.querySelector<HTMLButtonElement>('[data-handle]')
  if (!stage || !divider || !handle) continue

  const beforeLabel =
    figure.querySelector<HTMLElement>('.compare-tag-before')?.textContent?.trim() ?? 'Before'
  let split = clamp(Number(figure.dataset.compare ?? 50))

  const apply = (value: number) => {
    split = clamp(value)
    const rounded = Math.round(split)
    stage.style.setProperty('--split', `${split}%`)
    handle.setAttribute('aria-valuenow', String(rounded))
    handle.setAttribute('aria-valuetext', `${rounded}% ${beforeLabel}`)
  }

  const fromClientX = (clientX: number) => {
    const rect = stage.getBoundingClientRect()
    if (rect.width <= 0) return
    apply(((clientX - rect.left) / rect.width) * 100)
  }

  let dragging = false

  stage.addEventListener('pointerdown', (event) => {
    if (event.button !== 0 && event.pointerType === 'mouse') return
    dragging = true
    stage.setPointerCapture(event.pointerId)
    fromClientX(event.clientX)
    handle.focus({ preventScroll: true })
  })

  stage.addEventListener('pointermove', (event) => {
    if (!dragging) return
    fromClientX(event.clientX)
  })

  const release = (event: PointerEvent) => {
    if (!dragging) return
    dragging = false
    if (stage.hasPointerCapture(event.pointerId)) stage.releasePointerCapture(event.pointerId)
  }

  stage.addEventListener('pointerup', release)
  stage.addEventListener('pointercancel', release)

  handle.addEventListener('keydown', (event) => {
    const step = event.shiftKey ? 10 : 2
    let next: number | undefined
    if (event.key === 'ArrowLeft') next = split - step
    else if (event.key === 'ArrowRight') next = split + step
    else if (event.key === 'Home') next = 0
    else if (event.key === 'End') next = 100
    if (next === undefined) return
    event.preventDefault()
    apply(next)
  })

  divider.hidden = false
  handle.hidden = false
  figure.dataset.compareReady = ''
  apply(split)
}
