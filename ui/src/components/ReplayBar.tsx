import { type RunState } from '../reducer'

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
  onFollow,
}: Props) {
  return (
    <footer className="replay-bar">
      <div className="replay-controls">
        <button
          type="button"
          className="icon-button"
          onClick={() => onStep(-1)}
          disabled={run.cursor === 0}
          title="Step back one event"
        >
          ◀
        </button>
        <button
          type="button"
          className="icon-button primary"
          onClick={onPlayToggle}
          // At the end, Play replays from the start (see the viewer's playToggle).
          disabled={total === 0}
          title={playing ? 'Pause' : run.cursor >= total ? 'Replay from the start' : 'Play'}
        >
          {playing ? '⏸' : '▶'}
        </button>
        <button
          type="button"
          className="icon-button"
          onClick={() => onStep(1)}
          disabled={run.cursor >= total}
          title="Step one event"
        >
          ▶▏
        </button>
        {live ? (
          <button
            type="button"
            className={`icon-button text ${following ? "active" : ""}`}
            onClick={onFollow}
            title="Jump to the live tail"
          >
            Live
          </button>
        ) : null}
      </div>

      <input
        className="replay-range"
        type="range"
        min={0}
        max={Math.max(total, 1)}
        value={run.cursor}
        onChange={(event) => onScrub(Number.parseInt(event.target.value, 10))}
        aria-label="Scrub through events"
      />
      <span className="replay-counter" title={lastEventType ?? ''}>
        step {run.cursor} / {total}
      </span>
    </footer>
  )
}
