import { Handle, Position, type NodeProps } from '@xyflow/react'
import { createContext, useContext, type ReactNode } from 'react'
import { type RhysisNode, type Selection, portTop } from '../flow'
import type { VmSpec } from '../types'
import { privilegeReasons, vmBadge, vmGrants } from '../vm'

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
  connected,
  description,
  transferCount,
}: {
  nodeId: string
  side: 'input' | 'output'
  name: string
  required: boolean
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
      {required ? null : <span className="port-optional-tag">optional</span>}
    </button>
  )
}

/**
 * The VM rows under the ports: a badge with vCPU and memory, and for a
 * privileged spec a labelled marker plus its roles and network profile.
 */
function VmFooter({ spec, privileged }: { spec: VmSpec; privileged: boolean }) {
  const reasons = privilegeReasons(spec)
  return (
    <div
      className={`node-vm ${privileged ? 'privileged' : 'plain'}`}
      title={privileged ? `privileged VM: ${reasons.join('; ')}` : 'VM without roles or network'}
    >
      <div className="node-vm-row">
        <span className="vm-badge">VM</span>
        <span className="vm-size">{vmBadge(spec)}</span>
        {privileged ? (
          <span className="privileged-chip">
            <span className="privileged-glyph" aria-hidden="true">
              ⚠
            </span>
            privileged
          </span>
        ) : null}
      </div>
      {privileged ? <div className="node-vm-row vm-grants">{vmGrants(spec)}</div> : null}
    </div>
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
        data.vm ? 'has-vm' : '',
        data.privileged ? 'is-privileged' : '',
      ]
        .filter(Boolean)
        .join(' ')}
      data-node-id={data.nodeId}
    >
      <div className="node-head">
        <div className="node-title-row">
          <span className="node-title">{data.label}</span>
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
      {data.vm ? <VmFooter spec={data.vm} privileged={data.privileged} /> : null}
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
