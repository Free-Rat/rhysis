import { Handle, Position, type NodeProps } from '@xyflow/react'
import { createContext, useContext, type ReactNode } from 'react'
import { type RhysisNode, type Selection, portTop } from '../flow'

export type SelectionSink = {
  select: (selection: Selection) => void
}

export const FlowCallbacks = createContext<SelectionSink>({ select: () => {} })

export function useFlowCallbacks(): SelectionSink {
  return useContext(FlowCallbacks)
}

function PortRow({
  nodeId,
  side,
  name,
  required,
  sticky = false,
  connected,
  description,
  transferCount,
}: {
  nodeId: string
  side: 'input' | 'output'
  name: string
  required: boolean
  sticky?: boolean
  connected: boolean
  description?: string
  transferCount: number
}) {
  const { select } = useFlowCallbacks()
  return (
    <button
      type="button"
      className={[
        'port-row',
        side,
        required ? 'required' : 'optional',
        connected ? 'connected' : 'unconnected',
        transferCount > 0 ? 'has-transfers' : '',
      ]
        .filter(Boolean)
        .join(' ')}
      title={description ?? name}
      onClick={(event) => {
        event.stopPropagation()
        select({ kind: side, nodeId, port: name })
      }}
    >
      <span className="port-marker" aria-hidden="true" />
      <span className="port-name">{name}</span>
      {sticky ? <span className="port-optional-tag" title="keeps its last value across activations">sticky</span> : null}
      {required ? null : <span className="port-optional-tag">optional</span>}
    </button>
  )
}

function NodeCard({ data, selected }: NodeProps<RhysisNode>) {
  const status = data.status
  return (
    <div
      className={[
        'node-card',
        `status-${status}`,
        selected ? 'selected' : '',
        data.join ? 'is-join' : '',
        data.branch ? 'is-branch' : '',
      ]
        .filter(Boolean)
        .join(' ')}
      data-node-id={data.nodeId}
    >
      <div className="node-head">
        <div className="node-title-row">
          <span className="node-title">{data.label}</span>
          {data.activation > 1 ? (
            <span className="count-badge activation-badge" title={`ran ${data.activation} times`}>
              ×{data.activation}
            </span>
          ) : null}
          <span className={`status-chip status-${status}`}>{status}</span>
        </div>
        <div className="node-sub">
          <span className="node-package" title={data.hash}>
            {data.packageName}
          </span>
          {data.join ? <span className="topo-chip join">join</span> : null}
          {data.branch ? <span className="topo-chip branch">branch</span> : null}
        </div>
      </div>
      <div className="node-body">
        <div className="ports inputs">
          {data.inputs.map((port) => (
            <PortRow
              key={port.name}
              nodeId={data.nodeId}
              side="input"
              name={port.name}
              required={port.required}
              sticky={port.sticky}
              connected={port.connected}
              description={port.description}
              transferCount={port.transferCount}
            />
          ))}
        </div>
        <div className="ports outputs">
          {data.outputs.map((port) => (
            <PortRow
              key={port.name}
              nodeId={data.nodeId}
              side="output"
              name={port.name}
              required={port.required}
              connected={port.connected}
              description={port.description}
              transferCount={port.transferCount}
            />
          ))}
        </div>
      </div>
      {data.inputs.map((port, index) => (
        <Handle
          key={`in-${port.name}`}
          type="target"
          position={Position.Left}
          id={port.name}
          className={port.required ? 'handle required' : 'handle optional'}
          style={{ top: portTop(index) }}
        />
      ))}
      {data.outputs.map((port, index) => (
        <Handle
          key={`out-${port.name}`}
          type="source"
          position={Position.Right}
          id={port.name}
          className="handle required"
          style={{ top: portTop(index) }}
        />
      ))}
      {status === 'running' ? <div className="node-running-glow" aria-hidden="true" /> : null}
    </div>
  )
}

export const nodeTypes = { rhysis: NodeCard }

export function FlowCallbacksProvider({
  select,
  children,
}: SelectionSink & { children: ReactNode }) {
  return <FlowCallbacks.Provider value={{ select }}>{children}</FlowCallbacks.Provider>
}
