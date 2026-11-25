import { type ReactNode, useState } from 'react'
import { describeSchema, formatValue, type SchemaNode } from '../schemaView'
import { JsonBlock } from './JsonBlock'
import './SchemaView.css'

const OPEN_LEVELS = 1

const TYPE_LABEL: Record<string, string> = {
  string: 'text',
  union: 'one of',
  enum: 'one of',
  const: 'const',
  any: 'any',
  unresolved: 'unresolved',
  array: 'list',
}

function typeLabel(node: SchemaNode): string {
  return TYPE_LABEL[node.kind] ?? node.kind
}

// The summary starts with the type word; the rest is the detail line.
function detailOf(node: SchemaNode): string[] {
  const out: string[] = []
  if (node.kind === 'string' || node.kind === 'integer' || node.kind === 'number' || node.kind === 'array') {
    const word = node.kind === 'string' ? 'text' : node.kind === 'array' ? 'list' : node.kind
    const rest = node.summary.startsWith(word) ? node.summary.slice(word.length).replace(/^,?\s*(of\s+)?/, '') : node.summary
    if (rest) out.push(rest)
  } else if (node.kind === 'const' || node.kind === 'unresolved') {
    out.push(node.summary)
  }
  out.push(...node.constraints)
  if (node.note && node.kind !== 'unresolved') out.push(node.note)
  return out
}

function hasChildren(node: SchemaNode) {
  return (
    (node.properties?.length ?? 0) > 0 ||
    !!node.items ||
    (node.options?.length ?? 0) > 0 ||
    (node.additional !== undefined && typeof node.additional === 'object')
  )
}

function Children({ node, level }: { node: SchemaNode; level: number }) {
  const rows: ReactNode[] = []
  if (node.properties?.length) {
    const showOptional = node.properties.some((p) => p.required)
    for (const p of node.properties) {
      rows.push(
        <li className="schema-row" key={`p:${p.name}`}>
          <Row node={p.node} level={level} name={p.name} optional={showOptional && !p.required} />
        </li>,
      )
    }
  }
  if (node.items) {
    rows.push(
      <li className="schema-row" key="items">
        <Row node={node.items} level={level} name="each item" />
      </li>,
    )
  }
  node.options?.forEach((o, i) => {
    rows.push(
      <li className="schema-row" key={`o:${i}`}>
        <Row node={o} level={level} name={`option ${i + 1}`} />
      </li>,
    )
  })
  if (node.additional && typeof node.additional === 'object') {
    rows.push(
      <li className="schema-row" key="add">
        <Row node={node.additional} level={level} name="other fields" />
      </li>,
    )
  }
  return <ul className="schema-list">{rows}</ul>
}

function Row({
  node,
  level,
  name,
  optional,
}: {
  node: SchemaNode
  level: number
  name?: string
  optional?: boolean
}) {
  const nested = hasChildren(node)
  const details = detailOf(node)
  const head = (
    <>
      {name !== undefined && <span className="schema-name">{name}</span>}
      <span className="schema-type">{typeLabel(node)}</span>
      {optional && <span className="schema-optional">optional</span>}
    </>
  )
  const extra = (
    <>
      {node.enum && (
        <span className="schema-enum">
          {node.enum.map((v) => (
            <code className="schema-value" key={formatValue(v)}>
              {formatValue(v)}
            </code>
          ))}
        </span>
      )}
      {details.length > 0 && <p className="schema-line">{details.join(' · ')}</p>}
      {node.description && <p className="schema-line">{node.description}</p>}
    </>
  )
  if (!nested) {
    return (
      <div className="schema-leaf">
        <div className="schema-head">{head}</div>
        {extra}
      </div>
    )
  }
  return (
    <details className="schema-group" open={level < OPEN_LEVELS + 1}>
      <summary className="schema-head">{head}</summary>
      {extra}
      <div className="schema-nest">
        <Children node={node} level={level + 1} />
      </div>
    </details>
  )
}

export function SchemaView({ schema }: { schema: unknown; name?: string }) {
  const [raw, setRaw] = useState(false)
  const root = describeSchema(schema)
  const props = root.kind === 'object' ? (root.properties ?? []) : []
  const allOptional = props.length > 0 && !props.some((p) => p.required)
  const caption = [root.id ?? root.title, allOptional ? 'all fields optional' : undefined]
    .filter(Boolean)
    .join(' · ')
  // A plain object renders its fields directly; anything else gets one row.
  const flat = root.kind === 'object' && typeof root.additional !== 'object'
  return (
    <div className="schema-view">
      <div className="schema-caption">
        <span className="schema-caption__text" title={root.id ?? root.title}>
          {caption}
        </span>
        <button
          type="button"
          className="schema-raw-toggle"
          aria-expanded={raw}
          onClick={() => setRaw((v) => !v)}
        >
          {raw ? 'Hide JSON' : 'Raw JSON'}
        </button>
      </div>
      {flat ? (
        props.length > 0 ? (
          <Children node={{ ...root, properties: props }} level={0} />
        ) : (
          <p className="schema-line">object, no declared fields</p>
        )
      ) : (
        <ul className="schema-list">
          <li className="schema-row">
            <Row node={root} level={0} />
          </li>
        </ul>
      )}
      {raw && <JsonBlock value={schema === undefined ? null : schema} />}
    </div>
  )
}
