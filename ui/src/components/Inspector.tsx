import { type Selection } from '../flow'
import { type RunState, type Transfer, payloadErrorsOf } from '../reducer'
import { type Bundle, type JsonSchema, type Port, edgeId, endpointId } from '../types'
import { GRAPH_VM_HEADING_ID } from '../vm'
import { formatTimestamp } from './JsonBlock'
import { NodeInspector } from './NodeInspector'
import { PayloadErrors } from './PayloadErrors'
import { SchemaOutline } from './SchemaOutline'
import { ValueView } from './ValueView'
import { VmSection } from './VmSection'

type Props = {
  bundle: Bundle
  run: RunState
  selection: Selection
  onSelect: (selection: Selection) => void
  onClose: () => void
  summary: React.ReactNode
}

function PortDetail({
  bundle,
  nodeId,
  portName,
  spec,
  side,
  transfers,
  run,
  onSelect,
}: {
  bundle: Bundle
  nodeId: string
  portName: string
  spec: Port
  side: 'input' | 'output'
  transfers: Transfer[]
  run: RunState
  onSelect: (selection: Selection) => void
}) {
  const schema = bundle.schemas[spec.schema]
  const endpoint = `${nodeId}.${portName}`
  const rejected = payloadErrorsOf(run, { node: nodeId, port: portName, direction: side })
  const runInput =
    side === 'input' && Object.prototype.hasOwnProperty.call(run.inputs, endpoint)
      ? run.inputs[endpoint]
      : undefined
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
        <dt>schema</dt>
        <dd>
          <code>{spec.schema}</code>
        </dd>
      </dl>
      {runInput !== undefined ? (
        <>
          <h4>run input</h4>
          <ValueView value={runInput} label={`run input ${endpoint}`} rejections={rejected} />
        </>
      ) : rejected.length > 0 ? (
        <>
          <h4>rejected payload</h4>
          <PayloadErrors
            errors={rejected}
            note={
              side === 'output'
                ? 'Schema validation stopped this output before transfer.'
                : 'The engine rejected this input against its schema.'
            }
          />
        </>
      ) : null}
      <h4>schema</h4>
      <SchemaSection path={spec.schema} schema={schema} />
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
              {transfer.from} → {transfer.to}
            </span>
          </div>
          <ValueView
            value={transfer.data}
            label={`payload ${transfer.from} → ${transfer.to} at ${formatTimestamp(transfer.timestamp)}`}
          />
        </li>
      ))}
    </ul>
  )
}

function SchemaSection({ path, schema }: { path: string; schema: JsonSchema | undefined }) {
  if (!schema) {
    return (
      <p className="muted empty-note">
        The bundle has no schema <code>{path}</code>.
      </p>
    )
  }
  return <SchemaOutline schema={schema} label={`schema ${path}`} />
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
          <code>{spec?.schema ?? 'unknown'}</code>
        </dd>
        <dt>transferred</dt>
        <dd>{transfers.length}×</dd>
      </dl>
      <h4>payloads</h4>
      <TransferList transfers={transfers} />
      <h4>schema</h4>
      <SchemaSection path={spec?.schema ?? 'unknown'} schema={schema} />
    </section>
  )
}

export function Inspector({ bundle, run, selection, onSelect, onClose, summary }: Props) {
  let body: React.ReactNode
  switch (selection?.kind) {
    case 'node':
      body = <NodeInspector bundle={bundle} run={run} nodeId={selection.nodeId} onSelect={onSelect} />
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
              ? (run.transfers[`${selection.nodeId}.${selection.port}`] ?? [])
              : sentTransfers(bundle, run, selection.nodeId, selection.port)
          }
          run={run}
          onSelect={onSelect}
        />
      )
      break
    }
    default:
      body = (
        <>
          {bundle.graph.vm ? (
            <section className="panel-section">
              <VmSection vm={bundle.graph.vm} title="graph VM" headingId={GRAPH_VM_HEADING_ID} />
            </section>
          ) : null}
          {summary}
        </>
      )
  }
  const heading =
    selection?.kind === 'node'
      ? (bundle.nodes[selection.nodeId]?.interface.label ?? selection.nodeId)
      : selection?.kind === 'edge'
        ? 'Connection'
        : selection
          ? 'Port'
          : bundle.graph.vm
            ? "Run and graph VM"
            : run.outputs.length > 0
              ? "Result"
              : "Run"
  // `nokey`: React Flow leaves keys alone in here (its Space-to-pan would
  // otherwise stop Space from scrolling the inspector).
  return (
    <aside className="inspector nokey" aria-label="Details">
      <header className="panel-head">
        <strong>{heading}</strong>
        <button type="button" className="icon-button" aria-label="Close details" title="Close" onClick={onClose}>
          ×
        </button>
      </header>
      {/* Focusable, so the keyboard can scroll it. */}
      <div className="panel-body" tabIndex={0} role="region" aria-label="Details content">
        {body}
      </div>
    </aside>
  )
}

function sentTransfers(bundle: Bundle, run: RunState, nodeId: string, portName: string): Transfer[] {
  const transfers: Transfer[] = []
  for (const edge of bundle.graph.edges) {
    if (endpointId(edge.from) !== `${nodeId}.${portName}`) continue
    transfers.push(...(run.transfers[edgeId(edge)] ?? []))
  }
  return transfers
}
