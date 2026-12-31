import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { fetchRun, type RunSummary as RunRecord } from '../api'
import { GraphCanvas } from '../components/GraphCanvas'
import { Inspector } from '../components/Inspector'
import { Legend } from '../components/Legend'
import { RunSummary } from '../components/RunSummary'
import { ReplayBar } from '../components/ReplayBar'
import { type Selection, buildFlowElements } from '../flow'
import { layoutGraph, parseLayoutSidecar, type Positions } from '../layout'
import { endRun, nextStep, nextTick, replay, upsertEvent, type RunState } from '../reducer'
import { openRunEvents } from '../sse'
import { type Bundle, type Event, isInvalidVm } from '../types'
import { GRAPH_VM_HEADING_ID, isPrivileged, vmSize } from '../vm'
import { InvalidVmBadge, PrivilegedBadge } from '../components/VmBadges'

export type ViewerProps = {
  bundle: Bundle
  title: string
  subtitle?: string
  initialEvents?: Event[]
  liveRunId?: string
  statusHint?: string
  runForm?: ReactNode
  banner?: { kind: 'info' | 'error'; text: string } | null
  onOpenOther?: () => void
}

const HISTORY_NOTICE =
  'Event history may be incomplete. Nodes without a result are marked unknown.'

function verdict(status: string): string {
  const words: Record<string, string> = { ok: "Succeeded", failed: "Failed", running: "Running", idle: "Not run" }
  return words[status] ?? status
}

function prefersReducedMotion(): boolean {
  return (
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  )
}

export function Viewer({
  bundle,
  title,
  subtitle,
  initialEvents,
  liveRunId,
  statusHint,
  runForm,
  banner,
  onOpenOther,
}: ViewerProps) {
  const [events, setEvents] = useState<Event[]>(() => initialEvents ?? [])
  const [cursor, setCursor] = useState(0)
  const [playing, setPlaying] = useState(false)
  const [following, setFollowing] = useState(Boolean(liveRunId))
  const [selection, setSelection] = useState<Selection>(null)
  const [positions, setPositions] = useState<Positions>({})
  const [layoutEpoch, setLayoutEpoch] = useState(0)
  const [sidecar, setSidecar] = useState<Positions>({})
  const [sidecarName, setSidecarName] = useState<string | null>(null)
  const [flash, setFlash] = useState<ReadonlySet<string>>(new Set())
  const [liveError, setLiveError] = useState<string | null>(null)
  const [ended, setEnded] = useState<RunRecord | null>(null)
  const [panelOpen, setPanelOpen] = useState(false)
  const layoutInput = useRef<HTMLInputElement>(null)
  const startedRef = useRef(false)

  const graphVm = bundle.graph.vm
  const graphVmPrivileged = isPrivileged(graphVm)
  // The chip's accessible name starts with its visible text (label in name).
  const graphVmName = graphVm
    ? [
        ...(graphVmPrivileged ? ['privileged'] : []),
        'graph VM',
        isInvalidVm(graphVm) ? 'invalid VM spec' : vmSize(graphVm),
      ].join(' ') + ': show the spec in the inspector'
    : ''
  // Clearing the selection shows the graph VM in the inspector; focus follows.
  const [graphVmFocus, setGraphVmFocus] = useState(0)
  const showGraphVm = useCallback(() => {
    setSelection(null)
    setPanelOpen(true)
    setGraphVmFocus((count) => count + 1)
  }, [])
  useEffect(() => {
    if (graphVmFocus > 0) document.getElementById(GRAPH_VM_HEADING_ID)?.focus()
  }, [graphVmFocus])

  useEffect(() => {
    if (selection) setPanelOpen(true)
  }, [selection])

  const run: RunState = useMemo(() => {
    const state = replay(bundle.graph, events, cursor)
    return ended && cursor === events.length ? endRun(state, ended) : state
  }, [bundle, events, cursor, ended])
  const elements = useMemo(
    () => buildFlowElements(bundle, run, positions, selection, flash),
    [bundle, run, positions, selection, flash],
  )
  const total = events.length

  // Layout: bundle positions or a sidecar override auto-layout (read-only).
  useEffect(() => {
    let cancelled = false
    setPositions({})
    layoutGraph(bundle, sidecar)
      .then((next) => {
        if (cancelled) return
        setPositions(next)
        setLayoutEpoch((epoch) => epoch + 1)
      })
      .catch((error: unknown) => {
        if (cancelled) return
        setLiveError(`auto-layout failed: ${error instanceof Error ? error.message : String(error)}`)
      })
    return () => {
      cancelled = true
    }
  }, [bundle, sidecar])

  // Live run: one SSE stream, folded through the same reducer as replay.
  useEffect(() => {
    if (!liveRunId) return
    let record: RunRecord | null = null
    let openedAfterEnd = false
    let empty = 0
    const confirmation = new AbortController()
    let retry: number | undefined
    let deadline: number | undefined
    const source = openRunEvents(
      liveRunId,
      (event, offset) => {
        openedAfterEnd = false
        empty = 0
        if (event.type === 'run.finished') source.close()
        if (event.type === 'run.finished' && event.status === 'ok') {
          // The engine can succeed before the server fails to save its outputs.
          // Hold just this event until the run record confirms the outcome.
          const { signal } = confirmation
          const confirm = async (delay: number) => {
            const saved = await fetchRun(liveRunId, signal).catch(() => null)
            if (signal.aborted) return
            if (!saved || saved.status === 'running') {
              retry = window.setTimeout(() => confirm(Math.min(4000, delay * 2)), delay)
              return
            }
            window.clearTimeout(deadline)
            const final = { ...event, status: saved.status, outputs: saved.outputs ?? [], error: saved.error }
            setEvents((previous) => upsertEvent(previous, final, offset))
            if (saved.status === 'failed') setLiveError(saved.error ?? 'The server could not save the run.')
          }
          deadline = window.setTimeout(() => {
            confirmation.abort()
            window.clearTimeout(retry)
            setLiveError('Could not confirm the saved result. Reload the page to check again.')
          }, 30000)
          void confirm(250)
          return
        }
        setEvents((previous) => upsertEvent(previous, event, offset))
      },
      (reconnecting) => {
        // A killed engine logs no `run.finished`. Allow one empty reconnect
        // after the run ends, since the connection itself may have dropped.
        if (openedAfterEnd && reconnecting) empty++
        openedAfterEnd = false
        if (reconnecting && empty >= 2) {
          source.close()
          setEnded(record)
          return
        }
        setLiveError(
          reconnecting
            ? 'Live connection lost; reconnecting from the last event…'
            : 'The server refused the live connection. Reload the page to try again.',
        )
        if (record) return
        fetchRun(liveRunId).then(
          (next) => {
            if (next.status !== 'running') record = next
          },
          () => {}, // The server is away; the next lost connection asks again.
        )
      },
    )
    source.onopen = () => {
      setLiveError(null)
      openedAfterEnd = record !== null
    }
    return () => {
      source.close()
      confirmation.abort()
      window.clearTimeout(retry)
      window.clearTimeout(deadline)
    }
  }, [liveRunId])

  // Following the live tail keeps the cursor at the end of the log.
  useEffect(() => {
    if (following) setCursor(events.length)
  }, [following, events])

  // Replay of a recorded log: open by playing it through once.
  useEffect(() => {
    if (startedRef.current || liveRunId) return
    startedRef.current = true
    if (!initialEvents || initialEvents.length === 0) return
    if (prefersReducedMotion()) {
      setCursor(initialEvents.length)
      return
    }
    setPlaying(true)
  }, [initialEvents, liveRunId])

  // Play advances a whole transfer wave per tick so bursts animate honestly.
  useEffect(() => {
    if (!playing) return
    if (cursor >= total) {
      setPlaying(false)
      return
    }
    const isTransfer = events[cursor]?.type === 'edge.transferred'
    const delay = isTransfer ? 620 : 170
    const timer = setTimeout(() => {
      setCursor((previous) => Math.max(previous, nextTick(events, previous)))
    }, delay)
    return () => clearTimeout(timer)
  }, [playing, cursor, total, events])

  // The canvas flashes the edges of the wave currently under the cursor.
  useEffect(() => {
    if (run.wave.length === 0 || cursor === 0) return
    setFlash(new Set(run.wave))
    const timer = setTimeout(() => setFlash(new Set()), 950)
    return () => clearTimeout(timer)
  }, [run.waveIndex, cursor, run.wave])

  const scrub = useCallback((next: number) => {
    setPlaying(false)
    setFollowing(false)
    setCursor(Math.max(0, next))
  }, [])

  const step = useCallback(
    (delta: number) => {
      setPlaying(false)
      setFollowing(false)
      setCursor((previous) =>
        delta > 0 ? nextStep(events, previous) : Math.max(0, previous + delta),
      )
    },
    [events],
  )

  const playToggle = useCallback(() => {
    setFollowing(false)
    setPlaying((previous) => {
      if (!previous && cursor >= total) setCursor(0)
      return !previous
    })
  }, [cursor, total])

  const restart = useCallback(() => {
    setPlaying(false)
    setFollowing(false)
    setCursor(0)
  }, [])

  const follow = useCallback(() => {
    if (!liveRunId) return
    setPlaying(false)
    setFollowing(true)
  }, [liveRunId])

  // Keyboard: space plays/pauses, arrows step, Home/End jump. Only when there
  // is something to replay, and never while focus is in the inspector (whose
  // content scrolls with these keys) or on a control that handles Space itself.
  const hasReplay = total > 0 || Boolean(liveRunId)
  useEffect(() => {
    if (!hasReplay) return
    const onKey = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null
      if (target && /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName)) return
      if (target?.closest('.inspector')) return
      const control = target?.closest(
        // React Flow selects a focused node or edge wrapper with Space.
        'button, a[href], summary, [role="button"], [contenteditable="true"], ' +
          '.react-flow__node[tabindex], .react-flow__edge[tabindex]',
      )
      if (event.key === ' ' && control) return
      if (event.key === ' ') {
        event.preventDefault()
        playToggle()
      } else if (event.key === 'ArrowRight') {
        event.preventDefault()
        step(1)
      } else if (event.key === 'ArrowLeft') {
        event.preventDefault()
        step(-1)
      } else if (event.key === 'Home') {
        event.preventDefault()
        restart()
      } else if (event.key === 'End') {
        event.preventDefault()
        if (liveRunId) follow()
        else scrub(total)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [hasReplay, playToggle, step, restart, follow, scrub, total, liveRunId])

  const onSidecarFile = async (file: File | null) => {
    if (!file) return
    try {
      const raw: unknown = JSON.parse(await file.text())
      setSidecar(parseLayoutSidecar(raw))
      setSidecarName(file.name)
    } catch (error) {
      setLiveError(
        `layout sidecar rejected: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
  }

  const errorText = liveError ?? ended?.error ?? (banner?.kind === 'error' ? banner.text : null)
  const lastEvent = cursor > 0 ? events[cursor - 1] : undefined
  const nodeStatusMap = Object.fromEntries(
    Object.entries(run.nodes).map(([id, state]) => [id, state.status]),
  )

  return (
    <div className="viewer">
      <header className="top-bar">
        <div className="brand">
          <span className="brand-name">rhysis</span>
          <span className="brand-kind">viewer</span>
        </div>
        <div className="top-title">
          <strong>{title}</strong>
          {graphVm ? (
            <button
              type="button"
              className={`graph-vm-chip ${graphVmPrivileged ? 'privileged privileged-edge' : 'plain'}`}
              aria-label={graphVmName}
              title="Show the graph VM spec in the inspector"
              onClick={showGraphVm}
            >
              {graphVmPrivileged ? <PrivilegedBadge /> : null}
              {isInvalidVm(graphVm) ? (
                <InvalidVmBadge />
              ) : (
                <span className="vm-size">
                  graph VM<span className="vm-size-detail"> · {vmSize(graphVm)}</span>
                </span>
              )}
            </button>
          ) : null}
          {statusHint || run.status !== "idle" ? (
            <span className={`status-chip run-${run.status === "idle" ? (statusHint ?? "idle") : run.status}`} title={subtitle}>
              {verdict(run.status === "idle" ? (statusHint ?? "idle") : run.status)}
            </span>
          ) : null}
        </div>
        <div className="top-actions">
          <button
            type="button"
            className="tool-button"
            onClick={() => {
              // From a node, edge or port this shows the summary; on the summary it toggles.
              if (selection) {
                setSelection(null)
                setPanelOpen(true)
              } else setPanelOpen((open) => !open)
            }}
            aria-pressed={panelOpen && !selection}
          >
            {run.outputs.length > 0 ? "Result" : "Details"}
          </button>
          {onOpenOther ? (
            <button type="button" className="tool-button" onClick={onOpenOther}>
              Open file
            </button>
          ) : null}
          <button
            type="button"
            className="tool-button"
            onClick={() => layoutInput.current?.click()}
            title="Load <graph>.layout.json positions"
          >
            Load layout
          </button>
          <input
            ref={layoutInput}
            type="file"
            accept="application/json,.json"
            hidden
            onChange={(event) => {
              void onSidecarFile(event.target.files?.[0] ?? null)
              event.target.value = ''
            }}
          />
          {sidecarName ? (
            <button
              type="button"
              className="tool-button"
              onClick={() => {
                setSidecar({})
                setSidecarName(null)
              }}
              title="Drop the sidecar and fall back to auto-layout"
            >
              {sidecarName} ×
            </button>
          ) : null}
        </div>
      </header>

      {ended ? (
        <div className={`banner ${errorText || ended.status === 'failed' ? 'error' : 'info'}`}>
          {errorText && `${errorText} · `}{HISTORY_NOTICE}{' '}
          <button type="button" className="link-button" onClick={() => window.location.reload()}>
            Reload
          </button>
        </div>
      ) : errorText ? (
        <div className="banner error">{errorText}</div>
      ) : null}

      <div className={`viewer-body ${panelOpen ? "panel-open" : ""}`}>
        <main className="canvas-wrap">
          {Object.keys(positions).length === 0 ? (
            <div className="loading">laying out graph…</div>
          ) : (
            <GraphCanvas
              elements={elements}
              onSelect={setSelection}
              layoutEpoch={layoutEpoch}
              panelOpen={panelOpen}
            />
          )}
          <div className="canvas-tools">
            <Legend vm={Boolean(graphVm) || Object.values(bundle.nodes).some((node) => node.vm)} />
          </div>
        </main>
        {panelOpen ? (
          <Inspector
            bundle={bundle}
            run={run}
            selection={selection}
            onSelect={setSelection}
            onClose={() => {
              setSelection(null)
              setPanelOpen(false)
            }}
            summary={<RunSummary bundle={bundle} run={run} runForm={runForm} />}
          />
        ) : null}

        {total > 0 || liveRunId ? (
          <ReplayBar
            run={run}
            total={total}
            playing={playing}
            following={following}
            live={Boolean(liveRunId)}
            lastEventType={lastEvent?.type}
            onScrub={scrub}
            onStep={step}
            onPlayToggle={playToggle}
            onFollow={follow}
          />
        ) : null}
      </div>
      <div
        id="rhysis-state"
        hidden
        data-run-status={run.status}
        data-cursor={cursor}
        data-total={total}
        data-wave-index={run.waveIndex}
        data-nodes={JSON.stringify(nodeStatusMap)}
        data-positions={JSON.stringify(positions)}
        data-selected={selection ? JSON.stringify(selection) : ''}
      />
    </div>
  )
}
