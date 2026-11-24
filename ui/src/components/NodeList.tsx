import { type Selection } from '../flow'
import type { RunState } from '../reducer'
import { type Bundle, type JsonValue } from '../types'
import { JsonBlock } from './JsonBlock'
import { PrivilegedBadge } from './VmBadges'

type Row = {
  nodeId: string
  label: string
  status: string
  logCount: number
  join: boolean
  branch: boolean
  vm: boolean
  privileged: boolean
}

type Props = {
  bundle: Bundle
  run: RunState
  rows: Row[]
  selection: Selection
  onSelect: (selection: Selection) => void
  extra?: React.ReactNode
}

function ValuesList({ values, title }: { values: Record<string, JsonValue>; title: string }) {
  const entries = Object.entries(values)
  if (entries.length === 0) return null
  return (
    <section className="side-section">
      <h3>{title}</h3>
      {entries.map(([key, value]) => (
        <div key={key} className="io-row">
          <code>{key}</code>
          <JsonBlock value={value} />
        </div>
      ))}
    </section>
  )
}

export function NodeList({ bundle, run, rows, selection, onSelect, extra }: Props) {
  const outputs: Record<string, JsonValue> = {}
  for (const entry of run.outputs) outputs[entry.port] = entry.data
  return (
    <aside className="node-list">
      <section className="side-section">
        <h3>nodes</h3>
        <ul>
          {rows.map((row) => {
            const selected = selection?.kind === 'node' && selection.nodeId === row.nodeId
            return (
              <li key={row.nodeId}>
                <button
                  type="button"
                  className={['node-row', selected ? 'selected' : '', row.vm ? 'has-vm' : '']
                    .filter(Boolean)
                    .join(' ')}
                  onClick={() => onSelect({ kind: 'node', nodeId: row.nodeId })}
                >
                  <span className={`status-dot status-${row.status}`} aria-hidden="true" />
                  <span className="node-row-label">{row.label}</span>
                  <span className="node-row-id">{row.nodeId}</span>
                  <span className="node-row-badges">
                    {row.join ? <span className="topo-chip join">join</span> : null}
                    {row.branch ? <span className="topo-chip branch">branch</span> : null}
                    {row.logCount > 0 ? <span className="count-badge">{row.logCount} log</span> : null}
                  </span>
                  {row.vm ? (
                    <span className="node-row-vm">
                      {row.privileged ? <PrivilegedBadge /> : null}
                      <span className="topo-chip vm-badge">VM</span>
                    </span>
                  ) : null}
                </button>
              </li>
            )
          })}
        </ul>
      </section>
      {Object.keys(run.inputs).length > 0 ? (
        <ValuesList title="run inputs" values={run.inputs} />
      ) : null}
      {Object.keys(outputs).length > 0 ? <ValuesList title="run outputs" values={outputs} /> : null}
      {run.error ? (
        <section className="side-section">
          <h3>run error</h3>
          <JsonBlock value={run.error} className="error-block" />
        </section>
      ) : null}
      {extra}
      <section className="side-section legend">
        <h3>legend</h3>
        <ul>
          <li>
            <span className="port-marker filled" /> required port
          </li>
          <li>
            <span className="port-marker hollow" /> optional port
          </li>
          <li>
            <span className="topo-chip join">join</span> all required inputs must arrive
          </li>
          <li>
            <span className="topo-chip branch">branch</span> one of several outputs is selected
          </li>
          {bundle.graph.vm || rows.some((row) => row.vm) ? (
            <>
              <li>
                <span className="topo-chip vm-badge">VM</span> declares a VM spec
              </li>
              <li>
                <PrivilegedBadge /> may get a role or network access (or the spec is
                invalid)
              </li>
            </>
          ) : null}
        </ul>
      </section>
      <section className="side-section">
        <h3>graph</h3>
        <p className="muted mono wrap">{bundle.hash}</p>
      </section>
    </aside>
  )
}
