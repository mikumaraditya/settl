export function profileLink(section, returnTo) {
  return '/profile?' + new URLSearchParams({ section, ...(returnTo && { returnTo }) })
}

export function safeReturnTo(value) {
  if (typeof value !== 'string' || !value.startsWith('/') || value.startsWith('//') || value.includes('\\')) return ''
  const target = new URL(value, window.location.origin)
  if (target.origin !== window.location.origin) return ''
  return /^\/(dashboard|groups|alerts|finn|group\/[\da-f]{24}(\/statement)?|settle\/[\da-f]{24})$/i.test(target.pathname)
    ? target.pathname + target.search
    : ''
}
