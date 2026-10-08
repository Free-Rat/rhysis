import {
  Background,
  BackgroundVariant,
  Controls,
  MiniMap,
  ReactFlow,
  type Edge,
  type Node,
} from '@xyflow/react'
import '@xyflow/react/dist/style.css'
import { useCallback } from 'react'
import { type FlowElements, type Selection } from '../flow'
import { FlowCallbacksProvider, nodeTypes } from './NodeCard'

type Props = {
  elements: FlowElements
  onSelect: (selection: Selection) => void
  /** Bumps when a fresh layout arrives; remounting refits the view. */
  layoutEpoch: number
}

export function GraphCanvas({ elements, onSelect, layoutEpoch }: Props) {
  const select = useCallback((next: Selection) => onSelect(next), [onSelect])

  return (
    <FlowCallbacksProvider select={select}>
      <ReactFlow
        key={layoutEpoch}
        nodes={elements.nodes as Node[]}
        edges={elements.edges as Edge[]}
        nodeTypes={nodeTypes}
        fitView
        fitViewOptions={{ padding: 0.18, maxZoom: 1.1 }}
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
        <Background variant={BackgroundVariant.Dots} gap={22} size={1} color="#2a3142" />
        <Controls showInteractive={false} />
        <MiniMap
          pannable
          zoomable
          nodeStrokeWidth={3}
          nodeColor="#2b364c"
          nodeStrokeColor="#6ea8ff"
          maskColor="rgba(11, 15, 22, 0.72)"
          style={{ background: '#151a23' }}
        />
      </ReactFlow>
    </FlowCallbacksProvider>
  )
}
