import { Handle, Position, type NodeProps } from '@xyflow/react'
import { createContext, useContext, type CSSProperties, type ReactNode } from 'react'
import { type RhysisNode, type Selection, portTop } from '../flow'
import {
  CARD_BORDER,
  HEAD_BOX,
  PORT_ROW,
  PORTS_PADDING_BOTTOM,
  PORTS_PADDING_TOP,
} from '../layout'
import { type VmDeclaration, isInvalidVm } from '../types'
import {
  VM_BORDER,
  VM_PADDING,
  VM_ROW,
  isPrivileged,
  privilegeReasons,
  vmFooterHeight,
  vmSize,
} from '../vm'
import { InvalidVmBadge, PrivilegedBadge } from './VmBadges'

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
 * One quiet row under the ports: the size, and an amber "privileged" mark when
 * the VM may get a role or network (the grants are in the inspector). Heights
 * come from vm.ts, the same numbers nodeSize uses.
 */
function VmFooter({ vm }: { vm: VmDeclaration }) {
  const privileged = isPrivileged(vm)
  return (
    <div
      className={`node-vm ${privileged ? 'privileged' : 'plain'}`}
      style={{
        height: vmFooterHeight(vm),
        borderTopWidth: VM_BORDER,
        paddingTop: VM_PADDING,
        paddingBottom: VM_PADDING,
      }}
      title={
        privileged
          ? `privileged VM: ${privilegeReasons(vm).join('; ')}`
          : 'VM without roles or network'
      }
    >
      <div className="node-vm-row" style={{ height: VM_ROW }}>
        {privileged ? <PrivilegedBadge /> : <span className="vm-label">VM</span>}
        {isInvalidVm(vm) ? <InvalidVmBadge /> : <span className="vm-size">{vmSize(vm)}</span>}
      </div>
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
        data.privileged ? 'is-privileged privileged-edge' : '',
      ]
        .filter(Boolean)
        .join(' ')}
      // The port row height reaches CSS from layout.ts (.port-row uses it).
      style={{ borderWidth: CARD_BORDER, '--port-row': `${PORT_ROW}px` } as CSSProperties}
      data-node-id={data.nodeId}
      data-height={data.height}
    >
      <div className="node-head" style={{ height: HEAD_BOX }}>
        <div className="node-heading">
          <span className="node-title" title={data.label}>
            {data.label}
          </span>
          <div className="node-sub">
            {data.packageName.toLowerCase() === data.label.trim().toLowerCase() ? null : (
              <span className="node-package" title={`${data.packageName} · ${data.hash}`}>
                {data.packageName}
              </span>
            )}
            {data.join ? (
              <span className="topo-chip join" title="join: waits until all required inputs have arrived">
                join
              </span>
            ) : null}
            {data.branch ? (
              <span className="topo-chip branch" title="branch: sends on one of several outputs">
                branch
              </span>
            ) : null}
          </div>
        </div>
        {status === "pending" ? null : (
          <span className={`status-mark status-${status}`} role="img" aria-label={status} title={status} />
        )}
      </div>
      <div
        className="node-body"
        style={{
          paddingTop: PORTS_PADDING_TOP,
          paddingBottom: PORTS_PADDING_BOTTOM,
          // nodeSize counts at least one port row, even for a node without ports.
          minHeight: PORTS_PADDING_TOP + PORT_ROW + PORTS_PADDING_BOTTOM,
        }}
      >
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
      {data.vm ? <VmFooter vm={data.vm} /> : null}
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
