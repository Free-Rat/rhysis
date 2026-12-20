import { type ReactElement, useMemo, useState } from 'react'
import { showHidden } from '../inspection'
import { SHOWN_CHARS, isContainer, scalarLine, serializeJson, sizeLabel } from '../jsonText'
import { pointerTokens } from '../pointer'
import type { PayloadError } from '../types'
import { CopyButton } from './CodeView'
import { PayloadErrors } from './PayloadErrors'

/** Entries of one object or list rendered at a time; more on request. */
const PAGE = 50
/** Containers right under the root start open when the root has at most this many entries. */
const OPEN_SIBLINGS = 20

type Container = unknown[] | Record<string, unknown>

const fmt = (n: number) => n.toLocaleString('en-US')

/** A "show more" line for a list cut at a page. */
export function MoreButton({ left, onMore }: { left: number; onMore: () => void }) {
  return (
    <p className="vv-more">
      {fmt(left)} more not shown ·{' '}
      <button type="button" className="link-button vv-more-button" onClick={onMore}>
        show {fmt(Math.min(PAGE, left))} more
      </button>
    </p>
  )
}

/**
 * Text in a focusable block, cut at SHOWN_CHARS with a note and a way to see
 * the rest; hidden and bidirectional characters show as escapes.
 */
export function ClippedPre({ text, label, className }: { text: string; label: string; className: string }) {
  const [all, setAll] = useState(false)
  const cut = !all && text.length > SHOWN_CHARS
  return (
    <>
      <pre className={className} tabIndex={0} role="region" aria-label={label}>
        {showHidden(cut ? text.slice(0, SHOWN_CHARS) : text)}
      </pre>
      {cut ? (
        <p className="vv-more vv-clipped">
          showing {fmt(SHOWN_CHARS)} of {fmt(text.length)} characters ·{' '}
          <button type="button" className="link-button vv-more-button" onClick={() => setAll(true)}>
            show all
          </button>
        </p>
      ) : null}
    </>
  )
}

/** The JSON of a value, serialized when this mounts (the Raw view), never before. */
export function RawJson({ value, label }: { value: unknown; label: string }) {
  const text = useMemo(() => {
    try {
      return serializeJson(value)
    } catch {
      return null
    }
  }, [value])
  if (text === null) return <p className="muted">This value cannot be written as JSON.</p>
  return <ClippedPre text={text} label={label} className="json-block vv-raw" />
}

function Scalar({ value }: { value: unknown }) {
  const [all, setAll] = useState(false)
  if (isContainer(value)) return <span className="vv-muted">{Array.isArray(value) ? '[ ]' : '{ }'}</span>
  const { text, cut } = scalarLine(value, all ? Infinity : 500)
  const kind = typeof value === 'string' ? 'vv-text' : typeof value === 'number' ? 'vv-number' : 'vv-muted'
  return (
    <span className="vv-val">
      <span className={kind}>{showHidden(text)}</span>
      {cut > 0 ? (
        <button type="button" className="link-button vv-more-button" onClick={() => setAll(true)}>
          {' '}+{fmt(cut)} characters
        </button>
      ) : null}
    </span>
  )
}

const sizeOf = (value: Container) => (Array.isArray(value) ? value.length : Object.keys(value).length)

/** A location the engine rejected, as pointer tokens, with its reason. */
type Mark = { tokens: string[]; reason: string }

function MarkNote({ reasons }: { reasons: string[] }) {
  return (
    <span className="vv-mark-note" role="note">
      {showHidden(reasons.join(' · '))}
    </span>
  )
}

function Entry({
  name,
  value,
  depth,
  startOpen,
  marks,
}: {
  name: string
  value: unknown
  depth: number
  startOpen: boolean
  marks: Mark[]
}) {
  const here = marks.filter((mark) => mark.tokens.length === depth + 1).map((mark) => mark.reason)
  // A replay can contain a deeper pointer than the browser can safely expand.
  const [open, setOpen] = useState(startOpen || (depth < 32 && marks.some((mark) => mark.tokens.length > depth + 1)))
  const size = isContainer(value) ? sizeOf(value) : 0
  const marked = here.length > 0 ? ' vv-marked' : ''
  if (isContainer(value) && size > 0) {
    return (
      <details className={`vv-nest${marked}`} open={open} onToggle={(event) => setOpen(event.currentTarget.open)}>
        <summary>
          <span className="vv-key">{showHidden(name)}</span>
          <span className="vv-count">{sizeLabel(value, size)}</span>
          {here.length > 0 ? <MarkNote reasons={here} /> : null}
        </summary>
        {/* Children exist only while open: a large or deep value costs what is shown. */}
        {open ? (
          <div className="vv-guide">
            <Entries value={value} depth={depth + 1} marks={marks} />
          </div>
        ) : null}
      </details>
    )
  }
  return (
    <div className={`vv-row${marked}`}>
      <span className="vv-key">{showHidden(name)}</span>
      <Scalar value={value} />
      {here.length > 0 ? <MarkNote reasons={here} /> : null}
    </div>
  )
}

function Entries({ value, depth, marks }: { value: Container; depth: number; marks: Mark[] }) {
  const keys = useMemo(() => (Array.isArray(value) ? null : Object.keys(value)), [value])
  const size = keys ? keys.length : (value as unknown[]).length
  const [shown, setShown] = useState(PAGE)
  if (size === 0) return <Scalar value={value} />
  const end = Math.min(size, shown)
  // Pin a rejected field beyond the page without rendering every preceding sibling.
  const indices = new Set(Array.from({ length: end }, (_, i) => i))
  for (const { tokens } of marks) {
    const token = tokens[depth]
    if (token === undefined) continue
    const index = keys ? keys.indexOf(token) : /^(0|[1-9]\d*)$/.test(token) ? Number(token) : -1
    if (index >= end && index < size) indices.add(index)
  }
  const rows: ReactElement[] = []
  for (const i of indices) {
    const name = keys ? keys[i] : String(i)
    const child = keys ? (value as Record<string, unknown>)[name] : (value as unknown[])[i]
    const childMarks = marks.filter((mark) => mark.tokens[depth] === name)
    rows.push(
      <Entry
        key={name}
        name={name}
        value={child}
        depth={depth}
        startOpen={depth === 0 && size <= OPEN_SIBLINGS}
        marks={childMarks}
      />,
    )
  }
  return (
    <div className="vv-rows">
      {rows}
      {size > rows.length ? <MoreButton left={size - rows.length} onMore={() => setShown((n) => n + PAGE)} /> : null}
    </div>
  )
}

/**
 * A payload: objects and lists as an expandable tree with a Raw toggle, text
 * as written, other values as JSON. Copy gives the complete JSON (text: the
 * text itself), made on click.
 */
export function ValueView({
  value,
  label,
  rejections = [],
}: {
  value: unknown
  label: string
  /** Engine rejections of this value: listed above it and marked in the tree. */
  rejections?: PayloadError[]
}) {
  const [raw, setRaw] = useState(false)
  const container = isContainer(value)
  const text = typeof value === 'string'
  const caption = isContainer(value) ? sizeLabel(value, sizeOf(value)) : text ? 'text' : ''
  const copy = () => (typeof value === 'string' ? value : serializeJson(value))
  const marks = useMemo(
    () =>
      rejections.flatMap((error) => {
        const tokens = pointerTokens(error.pointer)
        return tokens && tokens.length > 0 ? [{ tokens, reason: error.reason }] : []
      }),
    [rejections],
  )
  return (
    <div
      className={`value-view${rejections.length > 0 ? ' vv-rejected' : ''}`}
      data-kind={container ? (Array.isArray(value) ? 'list' : 'object') : typeof value}
    >
      <PayloadErrors errors={rejections} note="The engine rejected this value." />
      <div className="vv-bar">
        <span className="vv-caption">{caption}</span>
        {container ? (
          <button
            type="button"
            className="icon-button text vv-button vv-raw-toggle"
            aria-pressed={raw}
            aria-label={`Raw JSON of ${label}`}
            onClick={() => setRaw((on) => !on)}
          >
            Raw
          </button>
        ) : null}
        <CopyButton text={copy} label={`${text ? 'text' : 'JSON'} of ${label}`} />
      </div>
      {typeof value === 'string' ? (
        <ClippedPre text={value} label={label} className="json-block" />
      ) : !isContainer(value) ? (
        <pre className="json-block">{scalarLine(value).text}</pre>
      ) : raw ? (
        <RawJson value={value} label={`Raw JSON of ${label}`} />
      ) : (
        <div className="vv-body">
          {/* Keyed by marks: new rejections re-open the path to them. */}
          <Entries key={JSON.stringify(marks.map((mark) => mark.tokens))} value={value} depth={0} marks={marks} />
        </div>
      )}
    </div>
  )
}
