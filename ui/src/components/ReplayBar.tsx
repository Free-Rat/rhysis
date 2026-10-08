import { type RunState, nodeStatusCounts } from '../reducer'

type Props = {
  run: RunState
  total: number
  playing: boolean
  following: boolean
  live: boolean
  lastEventType?: string
  onScrub: (cursor: number) => void
  onStep: (delta: number) => void
  onPlayToggle: () => void
  onRestart: () => void
  onFollow: () => void
}

export function ReplayBar({
  run,
  total,
  playing,
  following,
  live,
  lastEventType,
  onScrub,
  onStep,
  onPlayToggle,
  onRestart,
  onFollow,
}: Props) {
  const counts = nodeStatusCounts(run)
  return (
    <footer className="replay-bar">
      <div className="replay-controls">
        <button type="button" className="tool-button" onClick={onRestart} title="Rewind to the first event">
          ⏮
        </button>
        <button
          type="button"
          className="tool-button"
          onClick={() => onStep(-1)}
          disabled={run.cursor === 0}
          title="Step back one event"
        >
          ◀
        </button>
        <button
          type="button"
          className="tool-button primary"
          onClick={onPlayToggle}
          disabled={run.cursor >= total && !playing}
          title={playing ? 'Pause' : 'Play'}
        >
          {playing ? '⏸' : '▶'}
        </button>
        <button
          type="button"
          className="tool-button"
          onClick={() => onStep(1)}
          disabled={run.cursor >= total}
          title="Step one event"
        >
          ▶▏
        </button>
        {live ? (
          <button
            type="button"
            className={`tool-button ${following ? 'active' : ''}`}
            onClick={onFollow}
            title="Jump to the live tail"
          >
            Live
          </button>
        ) : null}
      </div>

      <label className="replay-scrub">
        <input
          type="range"
          min={0}
          max={Math.max(total, 1)}
          value={run.cursor}
          onChange={(event) => onScrub(Number.parseInt(event.target.value, 10))}
          aria-label="Scrub through events"
        />
        <span className="replay-counter">
          event {run.cursor} / {total}
          {lastEventType ? <span className="muted"> · {lastEventType}</span> : null}
        </span>
      </label>

      <div className="replay-status">
        <span className={`status-chip run-${run.status}`}>run {run.status}</span>
        <span className="muted">
          {counts.ok} ok · {counts.failed} failed · {counts.running} running · {counts.skipped}{' '}
          skipped · {counts.pending} pending
        </span>
        {run.wave.length > 0 ? (
          <span className="wave-chip" key={run.waveIndex}>
            wave {run.waveIndex}: {run.wave.join(', ')}
          </span>
        ) : null}
      </div>
    </footer>
  )
}
