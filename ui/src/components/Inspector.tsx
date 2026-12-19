import { Fragment } from 'react'
import { type Selection } from '../flow'
import type { RunState, Transfer } from '../reducer'
import {
  type Bundle,
  type JsonSchema,
  type Port,
  type InvalidVmSpec,
  type VmDeclaration,
  type VmSpec,
  isInvalidVm,
  edgeId,
  endpointId,
} from '../types'
import { GRAPH_VM_HEADING_ID, isPrivileged, previewJson, privilegeReasons, vmFacts, vmSummaryLine } from '../vm'
import { InvalidVmBadge, PrivilegedBadge } from './VmBadges'
import { JsonBlock, formatTimestamp } from './JsonBlock'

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
              {transfer.from} → {transfer.to}
            </span>
          </div>
          <JsonBlock value={transfer.data} />
        </li>
      ))}
    </ul>
  )
}

/**
 * A VM spec (ADR 0010) with every field in the ADR's order. A privileged spec
 * (a role, or a network other than `none`) is labelled in words, not only
 * marked by colour.
 */
function VmSection({
  vm,
  title,
  headingId,
}: {
  vm: VmDeclaration
  title: string
  headingId?: string
}) {
  const privileged = isPrivileged(vm)
  return (
    <div className={`vm-section ${privileged ? 'privileged privileged-edge' : 'plain'}`}>
      <h4 id={headingId} tabIndex={headingId ? -1 : undefined}>
        {title}{' '}
        {privileged ? <PrivilegedBadge /> : <span className="topo-chip">no roles, no network</span>}
        {isInvalidVm(vm) ? <> <InvalidVmBadge /></> : null}
      </h4>
      {isInvalidVm(vm) ? (
        <p className="privileged-note">Marked privileged because the VM spec is invalid.</p>
      ) : privileged ? (
        <p className="privileged-note">May be given {privilegeReasons(vm).join(' and ')}.</p>
      ) : null}
      {isInvalidVm(vm) ? (
        <InvalidVmDetail vm={vm} />
      ) : (
        <>
          <p className="vm-summary">{vmSummaryLine(vm)}</p>
          <details className="vm-more">
            <summary>All fields</summary>
            <VmFacts spec={vm} />
          </details>
        </>
      )}
    </div>
  )
}

function InvalidVmDetail({ vm }: { vm: InvalidVmSpec }) {
  return (
    <>
      <p className="invalid-vm-note">
        This <code>vm</code> is not a valid VM spec, so no values are shown as if it were:
      </p>
      <ul className="invalid-vm-problems">
        {vm.problems.map((problem, index) => (
          <li key={index}>{problem}</li>
        ))}
      </ul>
      <h4>as parsed</h4>
      <pre className="json-block vm-raw">{previewJson(vm.raw ?? null)}</pre>
    </>
  )
}

function VmFacts({ spec }: { spec: VmSpec }) {
  return (
    <dl className="facts vm-facts">
      {vmFacts(spec).map((fact) => (
        <Fragment key={fact.field}>
          <dt>
            {fact.label}
            {fact.label !== fact.field && !fact.field.startsWith(fact.label) ? (
              <span className="vm-wire-name">{fact.field}</span>
            ) : null}
          </dt>
          <dd>
            {fact.list !== undefined ? (
              fact.list.length === 0 ? (
                <span className="muted">{fact.empty ?? 'empty'}</span>
              ) : (
                <ul className="vm-list">
                  {fact.list.map((item, index) => (
                    <li key={`${index}-${item}`}>
                      {fact.code ? <code className="wrap">{item}</code> : item}
                    </li>
                  ))}
                </ul>
              )
            ) : fact.code ? (
              <code className="wrap">{fact.value}</code>
            ) : (
              fact.value
            )}
          </dd>
        </Fragment>
      ))}
    </dl>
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
  onSelect: Props['onSelect']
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
      {iface.description ? <p className="description">{iface.description}</p> : null}
      {state && state.status !== "pending" && state.status !== "ok" ? (
        <p>
          <span className={`status-chip status-${state.status}`}>{state.status}</span>
        </p>
      ) : null}
      {node.vm ? <VmSection vm={node.vm} title="VM spec" /> : null}
      <h4>inputs</h4>
      <ul className="port-list">
        {Object.entries(iface.inputs).map(([name, spec]) => {
          const transfers = run.transfers[`${nodeId}.${name}`] ?? []
          return (
            <li key={name}>
              <button
                type="button"
                className={`port-chip ${spec.required ? 'required' : 'optional'}`}
                onClick={() => onSelect({ kind: 'input', nodeId, port: name })}
              >
                <span className="port-name">{name}</span>
                <span className="muted">{spec.required ? 'required' : 'optional'}</span>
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
          let count = 0
          for (const edge of bundle.graph.edges) {
            if (endpointId(edge.from) === `${nodeId}.${name}`) {
              count += (run.transfers[edgeId(edge)] ?? []).length
            }
          }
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
          <h4>node log</h4>
          <div className="log-lines">
            {state.logs.map((line, index) => (
              <div key={index} className="log-line">
                {line}
              </div>
            ))}
          </div>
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
      <details className="more">
        <summary>Details</summary>
        <dl className="facts">
          <dt>node</dt>
          <dd><code>{nodeId}</code></dd>
          <dt>package</dt>
          <dd><code>{node.package}</code></dd>
          <dt>hash</dt>
          <dd><code className="wrap">{node.hash}</code></dd>
          <dt>protocol</dt>
          <dd>{iface.protocol}, {iface.execution}</dd>
          {iface.category ? (
            <>
              <dt>category</dt>
              <dd>{iface.category}</dd>
            </>
          ) : null}
        </dl>
      </details>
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
          <code>{spec?.schema ?? 'unknown'}</code>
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

export function Inspector({ bundle, run, selection, onSelect, onClose, summary }: Props) {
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
              ? (run.transfers[`${selection.nodeId}.${selection.port}`] ?? [])
              : sentTransfers(bundle, run, selection.nodeId, selection.port)
          }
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
