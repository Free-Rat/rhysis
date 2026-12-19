import { useEffect, useState } from 'react'
import { ApiError, fetchPackageInspection } from './api'
import { type PackageInspection, failureMessage } from './inspection'

export type InspectionState =
  | { status: 'idle' }
  | { status: 'loading' }
  | { status: 'ready'; info: PackageInspection }
  | { status: 'failed'; message: string }

/** PackageReview is keyed by node and package. Switching nodes unmounts
 * the old review and aborts its request, even on a quick switch back. */
export function usePackageInspection(name: string) {
  const [state, setState] = useState<InspectionState>({ status: 'idle' })
  const loading = state.status === 'loading'
  useEffect(() => {
    if (!loading) return
    const controller = new AbortController()
    const { signal } = controller
    fetchPackageInspection(name, signal).then(
      (info) => {
        if (!signal.aborted) setState({ status: 'ready', info })
      },
      (error: unknown) => {
        if (signal.aborted) return
        const status = error instanceof ApiError ? error.status : -1
        const message = error instanceof Error ? error.message : String(error)
        setState({ status: 'failed', message: failureMessage(status, message, name) })
      },
    )
    return () => controller.abort()
  }, [loading, name])

  return { state, load: () => setState({ status: 'loading' }) }
}
