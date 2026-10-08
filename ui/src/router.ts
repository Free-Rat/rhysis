/**
 * A tiny history-API router for the three viewer routes:
 * `/` (bundle from picker or ?bundle=url), `/graphs/{id}/view`, `/runs/{id}/view`.
 */

export type Route =
  | { kind: 'home'; bundleUrl?: string }
  | { kind: 'graph'; id: string }
  | { kind: 'run'; id: string }
  | { kind: 'not-found'; path: string }

export function parseRoute(pathname: string, search: string): Route {
  const clean = pathname.replace(/\/+$/, '') || '/'
  const graph = clean.match(/^\/graphs\/([^/]+)\/view$/)
  if (graph) return { kind: 'graph', id: decodeURIComponent(graph[1]) }
  const run = clean.match(/^\/runs\/([^/]+)\/view$/)
  if (run) return { kind: 'run', id: decodeURIComponent(run[1]) }
  if (clean === '/') {
    const bundleUrl = new URLSearchParams(search).get('bundle') ?? undefined
    return { kind: 'home', ...(bundleUrl ? { bundleUrl } : {}) }
  }
  return { kind: 'not-found', path: pathname }
}

export function navigate(to: string): void {
  window.history.pushState({}, '', to)
  window.dispatchEvent(new PopStateEvent('popstate'))
}

export function onRouteChange(callback: () => void): () => void {
  window.addEventListener('popstate', callback)
  return () => window.removeEventListener('popstate', callback)
}

/**
 * Resolve a user-supplied asset URL (a `?bundle=` value or a layout URL) that
 * may be relative. Relative paths on a nested route resolve against the app
 * root, not the route's own directory.
 */
export function resolveAssetUrl(value: string): string {
  if (/^[a-z][a-z0-9+.-]*:/i.test(value)) return value
  const nested = /\/(graphs|runs)\/[^/]+\/view$/.test(window.location.pathname.replace(/\/+$/, ''))
  const base = nested ? `${window.location.origin}/` : window.location.href
  return new URL(value, base).toString()
}
