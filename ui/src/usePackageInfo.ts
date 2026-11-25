import { useEffect, useState } from 'react'
import { getPackageInfo } from './api'
import type { PackageInfo } from './packageInfo'

export type PackageState =
  | { status: 'loading' }
  | { status: 'ready'; info: PackageInfo }
  | { status: 'unavailable' }

const cache = new Map<string, Promise<PackageInfo | null>>()

/** Fetches a package once per page load; "unavailable" outside the server. */
export function usePackageState(name: string | undefined): PackageState {
  const [state, setState] = useState<PackageState>({ status: 'loading' })
  useEffect(() => {
    if (!name) {
      setState({ status: 'unavailable' })
      return
    }
    let cancelled = false
    setState({ status: 'loading' })
    let pending = cache.get(name)
    if (!pending) {
      pending = getPackageInfo(name).catch(() => null)
      cache.set(name, pending)
    }
    void pending.then((info) => {
      if (!cancelled) setState(info ? { status: 'ready', info } : { status: 'unavailable' })
    })
    return () => {
      cancelled = true
    }
  }, [name])
  return state
}
