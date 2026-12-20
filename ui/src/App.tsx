import { useCallback, useEffect, useState } from 'react'
import { type RunSummary, ApiError, fetchGraphBundle, fetchRun, startRun } from './api'
import { RunForm, type RunRejection } from './components/RunForm'
import { navigate, onRouteChange, parseRoute, type Route } from './router'
import type { Bundle, JsonValue } from './types'
import { Home } from './views/Home'
import { Viewer } from './views/Viewer'

function useRoute(): Route {
  const [route, setRoute] = useState<Route>(() =>
    parseRoute(window.location.pathname, window.location.search),
  )
  useEffect(
    () =>
      onRouteChange(() =>
        setRoute(parseRoute(window.location.pathname, window.location.search)),
      ),
    [],
  )
  return route
}

function errorText(cause: unknown): string {
  return cause instanceof ApiError || cause instanceof Error
    ? cause.message
    : String(cause)
}

function ErrorView({ message }: { message: string }) {
  return (
    <div className="landing">
      <header className="landing-head">
        <h1>could not load</h1>
      </header>
      <div className="banner error">{message}</div>
      <button type="button" className="tool-button primary" onClick={() => navigate('/')}>
        back to the viewer
      </button>
    </div>
  )
}

function GraphPage({ graphId }: { graphId: string }) {
  const [bundle, setBundle] = useState<Bundle | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [submitting, setSubmitting] = useState(false)
  const [runError, setRunError] = useState<string | undefined>(undefined)
  const [rejection, setRejection] = useState<RunRejection | undefined>(undefined)
  // GraphPage is keyed by graph ID. The draft survives closing the panel.
  const [draft, setDraft] = useState<Record<string, string>>({})

  useEffect(() => {
    let cancelled = false
    setBundle(null)
    setError(null)
    fetchGraphBundle(graphId)
      .then((next) => {
        if (!cancelled) setBundle(next)
      })
      .catch((cause: unknown) => {
        if (!cancelled) setError(errorText(cause))
      })
    return () => {
      cancelled = true
    }
  }, [graphId])

  const run = useCallback(
    (inputs: Record<string, JsonValue>) => {
      setSubmitting(true)
      setRunError(undefined)
      setRejection(undefined)
      startRun(graphId, inputs)
        .then(({ id }) => navigate(`/runs/${id}/view`))
        .catch((cause: unknown) => {
          if (cause instanceof ApiError && cause.payloadErrors.length > 0) {
            setRejection({ inputs, draft, errors: cause.payloadErrors })
          } else {
            setRunError(errorText(cause))
          }
        })
        .finally(() => setSubmitting(false))
    },
    [graphId, draft],
  )

  if (error) return <ErrorView message={`graph ${graphId}: ${error}`} />
  if (!bundle) return <LoadingView label={`loading graph ${graphId}…`} />
  return (
    <Viewer
      bundle={bundle}
      title={`graph ${graphId}`}
      subtitle={bundle.hash}
      runForm={
        <RunForm
          bundle={bundle}
          draft={draft}
          onDraft={setDraft}
          onSubmit={run}
          submitting={submitting}
          error={runError}
          rejection={rejection}
        />
      }
      onOpenOther={() => navigate('/')}
    />
  )
}

function RunPage({ runId }: { runId: string }) {
  const [summary, setSummary] = useState<RunSummary | null>(null)
  const [bundle, setBundle] = useState<Bundle | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    setSummary(null)
    setBundle(null)
    setError(null)
    // Fetch the run first, then the bundle of the graph version it executed.
    fetchRun(runId)
      .then(async (next) => {
        if (cancelled) return
        setSummary(next)
        setBundle(await fetchGraphBundle(next.graph))
      })
      .catch((cause: unknown) => {
        if (!cancelled) setError(errorText(cause))
      })
    return () => {
      cancelled = true
    }
  }, [runId])

  if (error) return <ErrorView message={`run ${runId}: ${error}`} />
  if (!bundle || !summary) return <LoadingView label={`loading run ${runId}…`} />
  return (
    <Viewer
      bundle={bundle}
      title={`run ${summary.id}`}
      subtitle={`graph ${summary.graph}`}
      liveRunId={runId}
      statusHint={summary.status}
      banner={
        summary.status === 'failed' && summary.error
          ? { kind: 'error', text: summary.error }
          : null
      }
      onOpenOther={() => navigate('/')}
    />
  )
}

function LoadingView({ label }: { label: string }) {
  return (
    <div className="landing">
      <header className="landing-head">
        <h1>rhysis viewer</h1>
      </header>
      <div className="loading">{label}</div>
    </div>
  )
}

function NotFound({ path }: { path: string }) {
  return (
    <ErrorView
      message={`no view at ${path}; expected /, /graphs/{id}/view or /runs/{id}/view`}
    />
  )
}

export default function App() {
  const route = useRoute()
  switch (route.kind) {
    case 'home':
      return <Home bundleUrl={route.bundleUrl} />
    case 'graph':
      return <GraphPage key={route.id} graphId={route.id} />
    case 'run':
      return <RunPage key={route.id} runId={route.id} />
    default:
      return <NotFound path={route.path} />
  }
}
