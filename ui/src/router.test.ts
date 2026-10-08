import { describe, expect, it } from 'vitest'
import { parseRoute } from './router'

describe('parseRoute', () => {
  it('reads the root with an optional bundle URL', () => {
    expect(parseRoute('/', '')).toEqual({ kind: 'home' })
    expect(parseRoute('/', '?bundle=examples/parallel.bundle.json')).toEqual({
      kind: 'home',
      bundleUrl: 'examples/parallel.bundle.json',
    })
  })

  it('matches graph and run views, tolerating trailing slashes', () => {
    expect(parseRoute('/graphs/abc123/view', '')).toEqual({ kind: 'graph', id: 'abc123' })
    expect(parseRoute('/runs/r-1/view/', '')).toEqual({ kind: 'run', id: 'r-1' })
    expect(parseRoute('/graphs/a%2Fb/view', '')).toEqual({ kind: 'graph', id: 'a/b' })
  })

  it('rejects anything else', () => {
    expect(parseRoute('/nope', '')).toEqual({ kind: 'not-found', path: '/nope' })
    expect(parseRoute('/graphs/abc', '')).toEqual({ kind: 'not-found', path: '/graphs/abc' })
  })
})
