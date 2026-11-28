import { useEffect, useState } from 'react'
import { getPackageInfo } from './api'
import type { PackageInfo } from './packageInfo'

export type PackageState =
  | { status: 'loading' }
  | { status: 'ready'; info: PackageInfo }
  | { status: 'unavailable' }

const cache = new Map<string, Promise<PackageInfo | null>>()

/**
 * Fetches a package once per page load; "unavailable" outside the server. A
 * failed request is not cached, so selecting the node again retries it.
 */
export function usePackageState(name: string | undefined): PackageState {
  // The state remembers which package it is for, so a new name never shows the old result.
  const [state, setState] = useState<{ name: string; state: PackageState } | null>(null)
  useEffect(() => {
    if (!name) return
    let cancelled = false
    let pending = cache.get(name)
    if (!pending) {
      pending = getPackageInfo(name).catch(() => null)
      cache.set(name, pending)
    }
    void pending.then((info) => {
      if (!info) cache.delete(name)
      if (!cancelled) setState({ name, state: info ? { status: 'ready', info } : { status: 'unavailable' } })
    })
    return () => {
      cancelled = true
    }
  }, [name])
  if (!name) return { status: 'unavailable' }
  return state?.name === name ? state.state : { status: 'loading' }
}
