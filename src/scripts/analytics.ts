/** Cookie-free, zero-PII pageview beacon to same-origin `/api/event`. */
navigator.sendBeacon?.(
  '/api/event',
  JSON.stringify({ t: 'view', p: location.pathname, r: document.referrer }),
)
