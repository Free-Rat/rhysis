import { type Selection, inputTransfers, outputTransfers } from '../flow'
import type { LogLine, RunState, Transfer } from '../reducer'
import {
  type Bundle,
  type JsonSchema,
  type Port,
  edgeId,
  endpointId,
} from '../types'
import { JsonBlock, formatTimestamp } from './JsonBlock'

type Props = {
  bundle: Bundle
  run: RunState
  selection: Selection
  onSelect: (selection: Selection) => void
}

function PortDetail({
  bundle,
  nodeId,
  portName,
  spec,
  side,
  transfers,
  onSelect,
}: {
  bundle: Bundle
  nodeId: string
  portName: string
  spec: Port
  side: 'input' | 'output'
  transfers: Transfer[]
  onSelect: (selection: Selection) => void
}) {
  const schema = bundle.schemas[spec.schema]
  return (
    <section className="inspector-section">
      <h3>
        <button type="button" className="link-button" onClick={() => onSelect({ kind: 'node', nodeId })}>
          {bundle.nodes[nodeId]?.interface.label ?? nodeId}
        </button>
        <span className="muted"> · </span>
        <span className="port-heading">
          {side} port <code>{portName}</code>
        </span>
      </h3>
      {spec.description ? <p className="description">{spec.description}</p> : null}
      <dl className="facts">
        <dt>endpoint</dt>
        <dd>
          <code>
            {nodeId}.{portName}</code>
        </dd>
        <dt>required</dt>
        <dd>{spec.required ? 'yes' : 'no (optional)'}</dd>
        {side === 'input' && spec.sticky ? (
          <>
            <dt>sticky</dt>
            <dd>yes: keeps its last value across activations</dd>
          </>
        ) : null}
        <dt>schema</dt>
        <dd>
          <code>{spec.schema}</code>
        </dd>
      </dl>
      <h4>schema</h4>
      <JsonBlock value={schema ?? { missing: spec.schema }} className="schema-block" />
      <h4>
        {side === 'input' ? 'received' : 'sent'} payloads{' '}
        <span className="muted">({transfers.length})</span>
      </h4>
      <TransferList transfers={transfers} />
    </section>
  )
}

function TransferList({ transfers }: { transfers: Transfer[] }) {
  if (transfers.length === 0) {
    return <p className="muted empty-note">No payload crossed this port yet.</p>
  }
  return (
    <ul className="transfer-list">
      {transfers.map((transfer, index) => (
        <li key={`${transfer.timestamp}-${index}`}>
          <div className="transfer-meta">
            <span className="mono">{formatTimestamp(transfer.timestamp)}</span>
            <span className="muted">
              {transfer.from} → {transfer.to} · activation {transfer.activation}
            </span>
          </div>
          <JsonBlock value={transfer.data} />
        </li>
      ))}
    </ul>
  )
}

function NodeDetail({
  bundle,
  run,
  nodeId,
  onSelect,
}: {
  bundle: Bundle
  run: RunState
  nodeId: string
  onSelect: (selection: Selection) => void
}) {
  const node = bundle.nodes[nodeId]
  const state = run.nodes[nodeId]
  if (!node) {
    return (
      <section className="inspector-section">
        <h3>
          <code>{nodeId}</code>
        </h3>
        <p className="muted">Unknown node: no bundle entry.</p>
      </section>
    )
  }
  const iface = node.interface
  return (
    <section className="inspector-section">
      <h3>
        {iface.label ?? nodeId} <span className={`status-chip status-${state?.status ?? 'pending'}`}>{state?.status ?? 'pending'}</span>
      </h3>
      {iface.description ? <p className="description">{iface.description}</p> : null}
      <dl className="facts">
        <dt>node id</dt>
        <dd>
          <code>{nodeId}</code>
        </dd>
        <dt>package</dt>
        <dd>
          <code>{node.package}</code>
        </dd>
        <dt>package hash</dt>
        <dd>
          <code className="wrap">{node.hash}</code>
        </dd>
        <dt>interface</dt>
        <dd>
          protocol {iface.protocol} · execution <code>{iface.execution}</code>
        </dd>
        {state && state.activation > 0 ? (
          <>
            <dt>activation</dt>
            <dd>
              {state.activation} <span className="muted">(latest; shown below)</span>
            </dd>
          </>
        ) : null}
        {iface.category ? (
          <>
            <dt>category</dt>
            <dd>
              <code>{iface.category}</code>
            </dd>
          </>
        ) : null}
      </dl>
      <h4>inputs</h4>
      <ul className="port-list">
        {Object.entries(iface.inputs).map(([name, spec]) => {
          const transfers = inputTransfers(bundle, run, nodeId, name)
          return (
            <li key={name}>
              <button
                type="button"
                className={`port-chip ${spec.required ? 'required' : 'optional'}`}
                onClick={() => onSelect({ kind: 'input', nodeId, port: name })}
              >
                <span className="port-name">{name}</span>
                <span className="muted">
                  {spec.required ? 'required' : 'optional'}
                  {spec.sticky ? ' · sticky' : ''}
                </span>
                {transfers.length > 0 ? (
                  <span className="count-badge">{transfers.length}</span>
                ) : null}
              </button>
            </li>
          )
        })}
      </ul>
      <h4>outputs</h4>
      <ul className="port-list">
        {Object.entries(iface.outputs).map(([name, spec]) => {
          const count = outputTransfers(bundle, run, nodeId, name).length
          return (
            <li key={name}>
              <button
                type="button"
                className={`port-chip ${spec.required ? 'required' : 'optional'}`}
                onClick={() => onSelect({ kind: 'output', nodeId, port: name })}
              >
                <span className="port-name">{name}</span>
                <span className="muted">{spec.required ? 'required' : 'optional'}</span>
                {count > 0 ? <span className="count-badge">{count}</span> : null}
              </button>
            </li>
          )
        })}
      </ul>
      {state && state.logs.length > 0 ? (
        <>
          <h4>
            node log{' '}
            {state.activation > 1 ? <span className="muted">· activation {state.activation}</span> : null}
          </h4>
          <LogLines lines={state.logs.filter((log) => log.activation === state.activation)} />
          {state.logs.some((log) => log.activation !== state.activation) ? (
            <details>
              <summary className="muted">earlier activations</summary>
              <LogLines lines={state.logs.filter((log) => log.activation !== state.activation)} prefix />
            </details>
          ) : null}
        </>
      ) : null}
      {state?.error ? (
        <>
          <h4>error</h4>
          <JsonBlock value={state.error} className="error-block" />
        </>
      ) : null}
      {state?.reason ? (
        <p className="muted">
          skipped: {state.reason}
        </p>
      ) : null}
    </section>
  )
}

function EdgeDetail({
  bundle,
  run,
  edgeKey,
}: {
  bundle: Bundle
  run: RunState
  edgeKey: string
}) {
  const edge = bundle.graph.edges.find((candidate) => edgeId(candidate) === edgeKey)
  const transfers = run.transfers[edgeKey] ?? []
  if (!edge) {
    return (
      <section className="inspector-section">
        <h3>
          <code>{edgeKey}</code>
        </h3>
        <p className="muted">Unknown edge.</p>
      </section>
    )
  }
  const spec = bundle.nodes[edge.to[0]]?.interface.inputs[edge.to[1]]
  const schema: JsonSchema | undefined = spec ? bundle.schemas[spec.schema] : undefined
  return (
    <section className="inspector-section">
      <h3>
        edge <code>{edgeKey}</code>
      </h3>
      <dl className="facts">
        <dt>from</dt>
        <dd>
          <code>{endpointId(edge.from)}</code>
        </dd>
        <dt>to</dt>
        <dd>
          <code>{endpointId(edge.to)}</code>
        </dd>
        <dt>schema</dt>
        <dd>
          <code>{spec?.schema ?? '—'}</code>
        </dd>
        <dt>transferred</dt>
        <dd>{transfers.length}×</dd>
      </dl>
      <h4>payloads</h4>
      <TransferList transfers={transfers} />
      <h4>schema</h4>
      <JsonBlock value={schema ?? { missing: spec?.schema }} className="schema-block" />
    </section>
  )
}

export function Inspector({ bundle, run, selection, onSelect }: Props) {
  let body: React.ReactNode
  switch (selection?.kind) {
    case 'node':
      body = <NodeDetail bundle={bundle} run={run} nodeId={selection.nodeId} onSelect={onSelect} />
      break
    case 'edge':
      body = <EdgeDetail bundle={bundle} run={run} edgeKey={selection.edgeId} />
      break
    case 'input':
    case 'output': {
      const side = selection.kind
      const node = bundle.nodes[selection.nodeId]
      const spec = node?.interface[side === 'input' ? 'inputs' : 'outputs'][selection.port]
      if (!spec) {
        body = <p className="muted">Unknown port.</p>
        break
      }
      body = (
        <PortDetail
          bundle={bundle}
          nodeId={selection.nodeId}
          portName={selection.port}
          spec={spec}
          side={side}
          transfers={
            side === 'input'
              ? inputTransfers(bundle, run, selection.nodeId, selection.port)
              : outputTransfers(bundle, run, selection.nodeId, selection.port)
          }
          onSelect={onSelect}
        />
      )
      break
    }
    default:
      body = (
        <section className="inspector-section">
          <h3>graph</h3>
          <dl className="facts">
            <dt>graph hash</dt>
            <dd>
              <code className="wrap">{bundle.hash}</code>
            </dd>
            <dt>nodes</dt>
            <dd>{Object.keys(bundle.graph.nodes).length}</dd>
            <dt>edges</dt>
            <dd>{bundle.graph.edges.length}</dd>
            <dt>schemas</dt>
            <dd>{Object.keys(bundle.schemas).length}</dd>
          </dl>
          <p className="muted empty-note">
            Select a node, port or edge on the canvas to inspect its interface, schema and
            payloads.
          </p>
        </section>
      )
  }
  return <aside className="inspector">{body}</aside>
}

function LogLines({ lines, prefix = false }: { lines: LogLine[]; prefix?: boolean }) {
  return (
    <div className="log-lines">
      {lines.map((log, index) => (
        <div key={index} className="log-line">
          {prefix ? <span className="muted">#{log.activation} </span> : null}
          {log.line}
        </div>
      ))}
    </div>
  )
}
