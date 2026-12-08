import { createContext, useContext, useEffect, useMemo, useRef, useState } from 'react'
import { highlight } from '../highlight'
import { type Validation as Result, validateAgainst } from '../schemaValidate'
import { type SchemaNode, type SchemaProperty, describeSchema } from '../schemaView'
import { type JsonValue, showBidi } from '../types'
import { type ValueNode, describeValue } from '../valueView'
import { SchemaView } from './SchemaView'
import './ValueView.css'

const OPEN_DEPTH = 2

/** Paths (`value.a[0]`) the schema complains about, so rows can mark themselves. */
const BadPaths = createContext<ReadonlySet<string>>(new Set())

const childPath = (path: string, key: string) =>
  /^[A-Za-z_$][\w$]*$/.test(key) ? `${path}.${key}` : `${path}[${JSON.stringify(key)}]`

function Scalar({ node }: { node: ValueNode }) {
  if (node.kind === 'number') return <span className="vv-number">{node.raw}</span>
  if (node.kind === 'boolean' || node.kind === 'null') {
    return <span className="vv-muted">{node.raw}</span>
  }
  const text = node.text ?? ''
  const quoted = text === '' || text !== text.trim()
  return <span className="vv-text">{showBidi(quoted ? JSON.stringify(text) : text)}</span>
}

function Chips({ node }: { node: ValueNode }) {
  return (
    <span className="vv-chips">
      {(node.items ?? []).map((item, i) => (
        <span className="vv-chip" key={i}>
          <Scalar node={item} />
        </span>
      ))}
      {node.more ? <span className="vv-more">… {node.more} more</span> : null}
    </span>
  )
}

function RawBlock({ node, text }: { node: ValueNode; text: string }) {
  const language = node.language ?? 'json'
  // Prose wraps; ASCII art, code and JSON keep their lines and scroll.
  const prose = language === "text" && text.split("\n").some((line) => line.length > 90)
  const lines = useMemo(() => {
    if (language === 'text') return null
    return highlight(text, language)
  }, [text, language])
  return (
    <pre className={`vv-raw${prose ? " vv-prose" : ""}`} tabIndex={0}>
      {lines
        ? lines.map((tokens, i) => (
            <span key={i}>
              {tokens.map((t, k) => (
                <span key={k} className={`code-${t.kind}`}>
                  {showBidi(t.text)}
                </span>
              ))}
              {i < lines.length - 1 ? '\n' : ''}
            </span>
          ))
        : showBidi(text)}
    </pre>
  )
}

function Table({ node }: { node: ValueNode }) {
  return (
    <div className="vv-table-wrap" tabIndex={0} role="region" aria-label="Table of values">
      <table className="vv-table">
        <thead>
          <tr>
            {(node.columns ?? []).map((column) => (
              <th key={column} scope="col">
                {showBidi(column)}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {(node.rows ?? []).map((row, r) => (
            <tr key={r}>
              {row.map((cell, c) => (
                <td key={c} className={cell?.kind === 'number' ? 'vv-num-cell' : undefined}>
                  {cell ? <Scalar node={cell} /> : <span className="vv-muted">–</span>}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
      {node.more ? <p className="vv-more">… {node.more} more rows</p> : null}
    </div>
  )
}

function summaryText(node: ValueNode): string {
  const n = node.size ?? 0
  if (node.kind === 'object') return `{ ${n} ${n === 1 ? 'field' : 'fields'} }`
  return `[ ${n} ${n === 1 ? 'item' : 'items'} ]`
}

interface Entry {
  key: string
  node: ValueNode
  schema?: SchemaNode
  description?: string
  /** The schema forbids this key. */
  extra?: boolean
}

/** Fields in the schema's order with required ones first; unknown keys last. */
function objectEntries(node: ValueNode, sn: SchemaNode | undefined): { entries: Entry[]; missing: SchemaProperty[] } {
  const fields = node.fields ?? []
  const props = sn?.kind === 'object' ? (sn.properties ?? []) : []
  if (props.length === 0 && !sn) return { entries: fields.map((f) => ({ key: f.key, node: f.node })), missing: [] }
  const byKey = new Map(fields.map((f) => [f.key, f.node]))
  const ordered = [...props.filter((p) => p.required), ...props.filter((p) => !p.required)]
  const entries: Entry[] = []
  const missing: SchemaProperty[] = []
  for (const p of ordered) {
    const child = byKey.get(p.name)
    if (child) {
      entries.push({ key: p.name, node: child, schema: p.node, description: p.node.description })
      byKey.delete(p.name)
    } else if (p.required && !node.more) missing.push(p) // with keys cut off, absence is not known here
  }
  // With fields left out of the outline, an unlisted key may still be declared.
  const forbidden = sn?.additional === 'forbidden' && !sn.truncated
  // patternProperties cover a field before additionalProperties applies.
  const patterns = (sn?.patterns ?? []).flatMap((p) => {
    try {
      return [new RegExp(p, 'u')]
    } catch {
      return []
    }
  })
  const allCompiled = patterns.length === (sn?.patterns ?? []).length
  for (const [key, child] of byKey) {
    const byPattern = patterns.some((re) => re.test(key))
    entries.push({
      key,
      node: child,
      // A pattern this browser cannot compile might cover it: no badge then.
      extra: forbidden && !byPattern && allCompiled,
      // A cut outline may have left this field out, and an uncompilable pattern
      // may cover it: no additionalProperties schema then.
      schema:
        !byPattern && allCompiled && !sn?.truncated && typeof sn?.additional === 'object' ? sn.additional : undefined,
    })
  }
  return { entries, missing }
}

/** The body of a container: rows for an object or a mixed list, chips, or a table. */
function Body({ node, depth, path, sn }: { node: ValueNode; depth: number; path: string; sn?: SchemaNode }) {
  if (node.kind === 'table') return <Table node={node} />
  if (node.kind === 'list' && node.inline) return <Chips node={node} />
  let entries: Entry[]
  let missing: SchemaProperty[] = []
  if (node.kind === 'object') ({ entries, missing } = objectEntries(node, sn))
  else {
    entries = (node.items ?? []).map((item, i) => ({ key: String(i), node: item, schema: sn?.items }))
  }
  return (
    <div className="vv-rows">
      {entries.map((entry) => (
        <Row
          key={entry.key}
          entry={entry}
          depth={depth}
          path={node.kind === 'object' ? childPath(path, entry.key) : `${path}[${entry.key}]`}
        />
      ))}
      {missing.map((p) => (
        <div className="vv-row vv-missing" key={`missing-${p.name}`}>
          <span className="vv-key">{showBidi(p.name)}</span>
          <div className="vv-val">
            <span className="vv-flag">missing</span>
            {p.node.description ? <span className="vv-desc">{p.node.description}</span> : null}
          </div>
        </div>
      ))}
      {node.more ? <p className="vv-more">… {node.more} more</p> : null}
    </div>
  )
}

function isContainer(node: ValueNode): boolean {
  return node.kind === 'object' || node.kind === 'list' || node.kind === 'table'
}

function Row({ entry, depth, path }: { entry: Entry; depth: number; path: string }) {
  const bad = useContext(BadPaths)
  const { node } = entry
  const marks = (
    <>
      {entry.extra ? <span className="vv-flag">not in schema</span> : null}
      {bad.has(path) ? <span className="vv-dot" role="img" aria-label="does not match the schema" title="does not match the schema" /> : null}
    </>
  )
  const empty = isContainer(node) && (node.size ?? 0) === 0
  if (isContainer(node) && !empty && !(node.kind === 'list' && node.inline)) {
    return (
      <details className="vv-nest" open={depth < OPEN_DEPTH}>
        <summary title={entry.description}>
          <span className="vv-key">{showBidi(entry.key)}</span>
          <span className="vv-count">{summaryText(node)}</span>
          {marks}
        </summary>
        {entry.description ? <span className="vv-desc vv-desc-nest">{entry.description}</span> : null}
        <div className="vv-guide">
          <Body node={node} depth={depth + 1} path={path} sn={entry.schema} />
        </div>
      </details>
    )
  }
  return (
    <div className="vv-row">
      <span className="vv-key" title={entry.description}>
        {showBidi(entry.key)}
      </span>
      <div className="vv-val">
        <Inline node={node} depth={depth} path={path} />
        {marks}
        {entry.description ? <span className="vv-desc">{entry.description}</span> : null}
      </div>
    </div>
  )
}

/** A value that sits on one row: scalars, chips, empty containers, raw text blocks. */
function Inline({ node, depth, path }: { node: ValueNode; depth: number; path: string }) {
  if (node.kind === 'raw') {
    return (
      <div>
        {node.note ? <span className="vv-caption">{node.note}</span> : null}
        <RawBlock node={node} text={node.text ?? node.raw} />
      </div>
    )
  }
  if (node.kind === 'json-in-text' && node.child) {
    return (
      <div>
        <span className="vv-caption">JSON inside a string</span>
        <Parsed node={node.child} depth={depth + 1} path={path} />
      </div>
    )
  }
  if (isContainer(node)) {
    if ((node.size ?? 0) === 0) {
      return <span className="vv-muted">{node.kind === 'object' ? '{ }' : '[ ]'}</span>
    }
    return <Chips node={node} />
  }
  return <Scalar node={node} />
}

function Parsed({ node, depth, path, sn }: { node: ValueNode; depth: number; path: string; sn?: SchemaNode }) {
  if (node.kind === 'raw' || node.kind === 'json-in-text') return <Inline node={node} depth={depth} path={path} />
  if (!isContainer(node)) return <Scalar node={node} />
  if ((node.size ?? 0) === 0) return <Inline node={node} depth={depth} path={path} />
  return <Body node={node} depth={depth} path={path} sn={sn} />
}

function Validation({ result }: { result: Result }) {
  if (result.ok && result.unchecked.length === 0) return <p className="vv-valid vv-ok">✓ matches the schema</p>
  if (result.ok) {
    return (
      <details className="vv-valid vv-partial">
        <summary>no problems found, but not every rule was checked</summary>
        <p className="vv-unchecked">Not checked: {result.unchecked.join(', ')}</p>
      </details>
    )
  }
  const n = result.problems.length
  const count = n >= 20 ? '20 or more problems' : `${n} ${n === 1 ? 'problem' : 'problems'}`
  return (
    <details className="vv-valid vv-bad">
      <summary>does not match the schema: {count}</summary>
      <ul className="vv-problems">
        {result.problems.map((p, i) => (
          <li key={i}>
            <code>{showBidi(p.path)}</code> {p.message}
          </li>
        ))}
      </ul>
      {result.unchecked.length > 0 ? <p className="vv-unchecked">Not checked: {result.unchecked.join(', ')}</p> : null}
    </details>
  )
}

const hasSchema = (schema: unknown) =>
  typeof schema === 'object' && schema !== null && !Array.isArray(schema)

/**
 * A payload shown parsed (fields, tables, chips) with a Raw toggle. Values
 * that are not parsable JSON show their raw text straight away. With a
 * `schema` it also says whether the value matches and shows the contract.
 */
export function ValueView({
  value,
  label,
  schema,
}: {
  value: JsonValue
  label?: string
  schema?: unknown
}) {
  const withSchema = hasSchema(schema)
  const sn = useMemo(() => (withSchema ? describeSchema(schema) : undefined), [schema, withSchema])
  const node = useMemo(
    () => describeValue(value, { textOnly: sn?.kind === 'string' }),
    [value, sn],
  )
  const result = useMemo(() => (withSchema ? validateAgainst(schema, value) : undefined), [schema, value, withSchema])
  const bad = useMemo(
    () => new Set(result && typeof value !== 'string' ? result.problems.map((p) => p.path) : []),
    [result, value],
  )
  const [showRaw, setShowRaw] = useState(false)
  const [copied, setCopied] = useState(false)
  const timer = useRef<number | undefined>(undefined)
  useEffect(() => () => window.clearTimeout(timer.current), [])

  const simple = !isContainer(node) && node.kind !== 'json-in-text' && node.kind !== 'raw'
  const isRaw = node.kind === 'raw'
  const toggleable = !simple && !isRaw
  const what = label ? ` of ${label}` : ''

  const copy = () => {
    void navigator.clipboard?.writeText(node.raw).then(
      () => {
        setCopied(true)
        window.clearTimeout(timer.current)
        timer.current = window.setTimeout(() => setCopied(false), 1500)
      },
      () => undefined,
    )
  }

  const validation = result ? <Validation result={result} /> : null
  const contract = withSchema ? (
    <details className="vv-schema">
      <summary>Schema</summary>
      <SchemaView schema={schema} />
    </details>
  ) : null

  if (simple) {
    return (
      <div className={`value-view${withSchema ? '' : ' vv-simple'}`} data-kind={node.kind}>
        {validation}
        <Scalar node={node} />
        {contract}
      </div>
    )
  }

  const caption = isRaw ? node.note : node.kind === 'json-in-text' ? 'JSON inside a string' : null

  return (
    <div className="value-view" data-kind={node.kind}>
      {validation}
      <div className="vv-bar">
        <span className="vv-caption">{showRaw && toggleable ? 'raw' : caption}</span>
        {toggleable ? (
          <button
            type="button"
            className="vv-button vv-raw-toggle"
            aria-pressed={showRaw}
            aria-label={showRaw ? `Show parsed value${what}` : `Show raw value${what}`}
            onClick={() => setShowRaw(!showRaw)}
          >
            Raw
          </button>
        ) : null}
        <button
          type="button"
          className="vv-button vv-copy"
          aria-label={`Copy raw value${what}`}
          aria-live="polite"
          onClick={copy}
        >
          {copied ? 'Copied' : 'Copy'}
        </button>
      </div>
      {isRaw ? (
        <RawBlock node={node} text={node.text ?? node.raw} />
      ) : showRaw ? (
        <RawBlock node={{ ...node, language: 'json' }} text={node.raw} />
      ) : (
        <BadPaths.Provider value={bad}>
          <div className="vv-body">
            <Parsed node={node} depth={0} path="value" sn={sn} />
          </div>
        </BadPaths.Provider>
      )}
      {contract}
    </div>
  )
}
