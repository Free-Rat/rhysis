import type { Selection } from '../flow'
import { type NodeRunState, type RunState, payloadErrorsOf } from '../reducer'
import { type Bundle, edgeId, endpointId } from '../types'
import { JsonBlock, formatTimestamp } from './JsonBlock'
import { PayloadErrors } from './PayloadErrors'
import { PackageReview } from './PackageReview'
import { VmSection } from './VmSection'

type Props = {
  bundle: Bundle
  run: RunState
  nodeId: string
  onSelect: (selection: Selection) => void
}

function Execution({ state }: { state: NodeRunState }) {
  const { status, startedAt, finishedAt, exitCode } = state
  const duration = startedAt !== undefined && finishedAt !== undefined && finishedAt >= startedAt
    ? finishedAt - startedAt
    : undefined
  return (
    <dl className="facts execution">
      <dt>status</dt>
      <dd><span className={`status-chip status-${status}`}>{status}</span></dd>
      {startedAt !== undefined ? (
        <>
          <dt>started</dt>
          <dd>{formatTimestamp(startedAt)}</dd>
        </>
      ) : null}
      {duration !== undefined ? (
        <>
          <dt>duration</dt>
          <dd>{duration < 1000 ? `${duration} ms` : `${duration / 1000} s`}</dd>
        </>
      ) : null}
      {exitCode != null ? (
        <>
          <dt>exit code</dt>
          <dd>{exitCode}</dd>
        </>
      ) : null}
    </dl>
  )
}

/**
 * One node: its VM spec, ports (each opens its own detail), what the run did
 * with it, and, on request, a review of its package from the server.
 */
export function NodeInspector({ bundle, run, nodeId, onSelect }: Props) {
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
  const rejected = payloadErrorsOf(run, { node: nodeId })
  return (
    <section className="inspector-section">
      {iface.description ? <p className="description">{iface.description}</p> : null}
      {state && state.status !== 'pending' ? <Execution state={state} /> : null}
      <h4>Permissions</h4>
      <p className="description">
        The current engine runs nodes as its own user, with that user’s filesystem and
        network access. Nodes inherit the engine’s environment.
        {node.vm || bundle.graph.vm ? ' The engine does not enforce VM settings.' : null}
      </p>
      {node.vm ? <VmSection vm={node.vm} title="Requested VM spec" /> : null}
      <PortList
        title="inputs"
        ports={iface.inputs}
        count={(name) => (run.transfers[`${nodeId}.${name}`] ?? []).length}
        rejected={(name) => rejected.some((e) => e.direction === 'input' && e.port === name)}
        onOpen={(port) => onSelect({ kind: 'input', nodeId, port })}
      />
      <PortList
        title="outputs"
        ports={iface.outputs}
        count={(name) => sentCount(bundle, run, `${nodeId}.${name}`)}
        rejected={(name) => rejected.some((e) => e.direction === 'output' && e.port === name)}
        onOpen={(port) => onSelect({ kind: 'output', nodeId, port })}
      />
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
      {state?.error && !state.payloadError ? (
        <>
          <h4>error</h4>
          <JsonBlock value={state.error} className="error-block" />
        </>
      ) : null}
      {rejected.length > 0 ? (
        <>
          <h4>rejected payloads</h4>
          <PayloadErrors errors={rejected} showPort />
        </>
      ) : null}
      {state?.reason ? <p className="muted">skipped: {state.reason}</p> : null}
      <details className="more">
        <summary>Details</summary>
        <dl className="facts">
          <dt>node</dt>
          <dd>
            <code>{nodeId}</code>
          </dd>
          <dt>package</dt>
          <dd>
            <code>{node.package}</code>
          </dd>
          <dt>hash</dt>
          <dd>
            <code className="wrap">{node.hash}</code>
          </dd>
          <dt>protocol</dt>
          <dd>
            {iface.protocol}, {iface.execution}
          </dd>
          {iface.category ? (
            <>
              <dt>category</dt>
              <dd>{iface.category}</dd>
            </>
          ) : null}
        </dl>
      </details>
      {/* Keyed by node: another node never shows this one's request or answer. */}
      <PackageReview key={JSON.stringify([nodeId, node.package])} node={node} />
    </section>
  )
}

function PortList({
  title,
  ports,
  count,
  rejected,
  onOpen,
}: {
  title: string
  ports: Record<string, { required: boolean }>
  count: (name: string) => number
  rejected: (name: string) => boolean
  onOpen: (port: string) => void
}) {
  return (
    <>
      <h4>{title}</h4>
      <ul className="port-list">
        {Object.entries(ports).map(([name, spec]) => {
          const transfers = count(name)
          return (
            <li key={name}>
              <button
                type="button"
                className={`port-chip ${spec.required ? 'required' : 'optional'}${rejected(name) ? ' rejected' : ''}`}
                onClick={() => onOpen(name)}
              >
                <span className="port-name">{name}</span>
                <span className="muted">{spec.required ? 'required' : 'optional'}</span>
                {rejected(name) ? <span className="rejected-tag">rejected</span> : null}
                {transfers > 0 ? <span className="count-badge">{transfers}</span> : null}
              </button>
            </li>
          )
        })}
      </ul>
    </>
  )
}

/** Payloads sent from an output endpoint, over every edge leaving it. */
function sentCount(bundle: Bundle, run: RunState, endpoint: string): number {
  let count = 0
  for (const edge of bundle.graph.edges) {
    if (endpointId(edge.from) === endpoint) count += (run.transfers[edgeId(edge)] ?? []).length
  }
  return count
}
