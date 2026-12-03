import { useEffect, useState } from 'react'

// Hash routes (#/live, #/console/pid, #/reserve?slot=A4): deep links and Back work without server rewrites.
export interface Route { path: string; segments: string[]; query: URLSearchParams }
const parse = (): Route => {
  const raw = window.location.hash.replace(/^#/, '') || '/'
  const [path, search = ''] = raw.split('?')
  const clean = '/' + path.split('/').filter(Boolean).join('/')
  return { path: clean, segments: clean.split('/').filter(Boolean), query: new URLSearchParams(search) }
}
export function navigate(to: string, options: { replace?: boolean } = {}) {
  const hash = '#' + (to.startsWith('/') ? to : '/' + to)
  if (options.replace) window.history.replaceState(null, '', hash); else if (window.location.hash !== hash) window.location.hash = hash
  if (options.replace) window.dispatchEvent(new HashChangeEvent('hashchange'))
}
export function useRoute() {
  const [route, setRoute] = useState(parse)
  useEffect(() => {
    const on = () => { setRoute(parse()); if (!window.location.hash.includes('#ps-')) window.scrollTo(0, 0) }
    window.addEventListener('hashchange', on)
    return () => window.removeEventListener('hashchange', on)
  }, [])
  return route
}
