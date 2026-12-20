import { useMemo, useState } from 'react'
import { showHidden } from '../inspection'
import { serializeJson } from '../jsonText'
import { type SchemaRow, describeSchema, schemaChildren } from '../schemaOutline'
import { CopyButton } from './CodeView'
import { MoreButton, RawJson } from './ValueView'

const PAGE = 50
/** Rows right under the root start open when there are at most this many. */
const OPEN_SIBLINGS = 20

function Head({ row }: { row: SchemaRow }) {
  return (
    <>
      {row.name !== undefined ? <span className="schema-name">{showHidden(row.name)}</span> : null}
      <span className="schema-type">{showHidden(row.type)}</span>
      {row.optional ? <span className="schema-optional">optional</span> : null}
    </>
  )
}

function Lines({ row }: { row: SchemaRow }) {
  return (
    <>
      {row.values ? (
        <span className="schema-enum">
          {row.values.map((value, i) => (
            <code className="schema-value" key={i}>
              {showHidden(value)}
            </code>
          ))}
        </span>
      ) : null}
      {row.details.length > 0 ? <p className="schema-line">{showHidden(row.details.join(' · '))}</p> : null}
      {row.title && row.title !== row.name ? <p className="schema-line">{showHidden(row.title)}</p> : null}
      {row.description ? <p className="schema-line">{showHidden(row.description)}</p> : null}
    </>
  )
}

function Row({ row, root, level, startOpen }: { row: SchemaRow; root: unknown; level: number; startOpen: boolean }) {
  const [open, setOpen] = useState(startOpen)
  if (!row.expandable) {
    return (
      <div className="schema-leaf">
        <div className="schema-head">
          <Head row={row} />
        </div>
        <Lines row={row} />
      </div>
    )
  }
  return (
    <details className="schema-group" open={open} onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary className="schema-head">
        <Head row={row} />
      </summary>
      <Lines row={row} />
      {/* Worked out only while open: a large or recursive schema costs what is shown. */}
      {open ? (
        <div className="schema-nest">
          <Rows parent={row} root={root} level={level + 1} />
        </div>
      ) : null}
    </details>
  )
}

function Rows({ parent, root, level }: { parent: SchemaRow; root: unknown; level: number }) {
  const [shown, setShown] = useState(PAGE)
  const { rows, total } = useMemo(() => schemaChildren(parent, root, shown), [parent, root, shown])
  return (
    <>
      <ul className="schema-list">
        {rows.map((row, i) => (
          <li className="schema-row" key={i}>
            <Row row={row} root={root} level={level} startOpen={level === 0 && total <= OPEN_SIBLINGS} />
          </li>
        ))}
      </ul>
      {total > shown ? <MoreButton left={total - shown} onMore={() => setShown((n) => n + PAGE)} /> : null}
    </>
  )
}

/**
 * A payload schema as a readable outline, opened level by level, with a Raw
 * toggle and Copy of its complete JSON. A plain object schema lists its
 * fields directly; any other gets one row.
 */
export function SchemaOutline({ schema, label }: { schema: unknown; label: string }) {
  const [raw, setRaw] = useState(false)
  const root = useMemo(() => describeSchema(schema), [schema])
  const flat = root.type === 'object' && root.expandable
  const id = typeof (schema as { $id?: unknown } | null)?.$id === 'string' ? (schema as { $id: string }).$id : undefined
  const caption = id ?? root.title ?? ''
  return (
    <div className="schema-view">
      <div className="vv-bar">
        <span className="vv-caption" title={showHidden(caption)}>
          {showHidden(caption)}
        </span>
        <button
          type="button"
          className="icon-button text vv-button vv-raw-toggle"
          aria-pressed={raw}
          aria-label={`Raw JSON of ${label}`}
          onClick={() => setRaw((on) => !on)}
        >
          Raw
        </button>
        <CopyButton text={() => serializeJson(schema)} label={`JSON of ${label}`} />
      </div>
      {raw ? (
        <RawJson value={schema} label={`Raw JSON of ${label}`} />
      ) : flat ? (
        <>
          {root.details.length > 0 || root.description ? <Lines row={{ ...root, title: undefined }} /> : null}
          <Rows parent={root} root={schema} level={0} />
        </>
      ) : (
        <ul className="schema-list">
          <li className="schema-row">
            <Row row={root} root={schema} level={0} startOpen />
          </li>
        </ul>
      )}
    </div>
  )
}
