import {
  Background,
  BackgroundVariant,
  Controls,
  ReactFlow,
  type Edge,
  type Node,
} from '@xyflow/react'
import '@xyflow/react/dist/style.css'
import { useCallback } from 'react'
import { type FlowElements, type Selection } from '../flow'
import { FlowCallbacksProvider, nodeTypes } from './NodeCard'

const PANEL_ROOM = 392

type Props = {
  elements: FlowElements
  onSelect: (selection: Selection) => void
  /** Bumps when a fresh layout arrives; remounting refits the view. */
  layoutEpoch: number
  /** The details panel floats over the right edge; the fit view leaves room. */
  panelOpen: boolean
}

export function GraphCanvas({ elements, onSelect, layoutEpoch, panelOpen }: Props) {
  const select = useCallback((next: Selection) => onSelect(next), [onSelect])

  return (
    <FlowCallbacksProvider select={select}>
      <ReactFlow
        key={layoutEpoch}
        nodes={elements.nodes as Node[]}
        edges={elements.edges as Edge[]}
        nodeTypes={nodeTypes}
        fitView
        fitViewOptions={{
          padding: { top: 0.12, left: 0.08, bottom: 0.18, right: panelOpen ? `${PANEL_ROOM}px` : 0.08 },
          maxZoom: 1.1,
        }}
        minZoom={0.15}
        maxZoom={2}
        nodesConnectable={false}
        nodesDraggable
        elementsSelectable
        deleteKeyCode={null}
        onNodeClick={(_, node) => onSelect({ kind: 'node', nodeId: node.id })}
        onEdgeClick={(_, edge) => onSelect({ kind: 'edge', edgeId: edge.id })}
        onPaneClick={() => onSelect(null)}
        onNodeDragStart={(_, node) => onSelect({ kind: 'node', nodeId: node.id })}
        proOptions={{ hideAttribution: false }}
      >
        <Background variant={BackgroundVariant.Dots} gap={22} size={1} color="#1d1d20" />
        <Controls showInteractive={false} />
      </ReactFlow>
    </FlowCallbacksProvider>
  )
}
