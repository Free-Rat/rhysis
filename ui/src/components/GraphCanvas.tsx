import {
  Background,
  BackgroundVariant,
  Controls,
  ReactFlow,
  useReactFlow,
  type Edge,
  type Node,
} from '@xyflow/react'
import '@xyflow/react/dist/style.css'
import { useCallback, useEffect, useRef } from 'react'
import { type FlowElements, type Selection } from '../flow'
import { FlowCallbacksProvider, nodeTypes } from './NodeCard'

const PANEL_ROOM = 392
const WIDE_ROOM = 800

type Props = {
  elements: FlowElements
  onSelect: (selection: Selection) => void
  /** Bumps when a fresh layout arrives; remounting refits the view. */
  layoutEpoch: number
  /** The details panel floats over the right edge; the fit view leaves room. */
  panelOpen: boolean
  /** The wide panel (source, definition) covers more: keep the selected node in view. */
  wide: boolean
  selectedNodeId: string | null
}

const isNarrow = () => window.innerWidth <= 900
const px = (n: number): `${number}px` => `${Math.round(n)}px`

type Padding = NonNullable<Parameters<ReturnType<typeof useReactFlow>['fitView']>[0]>['padding']

/**
 * Refits the view when the details panel opens or closes, on the same canvas:
 * remounting it would drop keyboard focus and an ongoing drag.
 */
function RefitOnPanel({ panelOpen, padding }: { panelOpen: boolean; padding: Padding }) {
  const { fitView } = useReactFlow()
  const first = useRef(true)
  const latest = useRef(padding)
  latest.current = padding
  useEffect(() => {
    if (first.current) {
      first.current = false
      return
    }
    void fitView({ padding: latest.current, maxZoom: 1.1, duration: 200 })
  }, [panelOpen, fitView])
  return null
}

/** Pans the selected node into the free area left of a wide panel. */
function FocusSelected({ nodeId, wide }: { nodeId: string | null; wide: boolean }) {
  const { fitView } = useReactFlow()
  useEffect(() => {
    if (!wide || !nodeId || isNarrow()) return
    void fitView({
      nodes: [{ id: nodeId }],
      padding: { right: px(WIDE_ROOM + 44), left: px(60), top: px(90), bottom: px(120) },
      maxZoom: 1,
      duration: 250,
    })
  }, [wide, nodeId, fitView])
  return null
}

export function GraphCanvas({ elements, onSelect, layoutEpoch, panelOpen, wide, selectedNodeId }: Props) {
  const select = useCallback((next: Selection) => onSelect(next), [onSelect])
  const narrow = isNarrow()
  // On a narrow window the panel is a bottom sheet: leave the lower half, not the right side.
  const padding = narrow
    ? { top: 0.12, left: 0.08, right: 0.08, bottom: panelOpen ? px(window.innerHeight * 0.52) : 0.18 }
    : { top: 0.12, left: 0.08, bottom: 0.18, right: panelOpen ? px(PANEL_ROOM) : 0.08 }

  return (
    <FlowCallbacksProvider select={select}>
      <ReactFlow
        key={layoutEpoch}
        nodes={elements.nodes as Node[]}
        edges={elements.edges as Edge[]}
        nodeTypes={nodeTypes}
        fitView
        fitViewOptions={{ padding, maxZoom: 1.1 }}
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
        // Keyboard route into the details: Enter or Space on a focused node or
        // edge wrapper (React Flow's own selection does not reach the panel).
        onKeyDown={(event) => {
          if (event.key !== 'Enter' && event.key !== ' ') return
          const target = event.target as Element
          const id = target.getAttribute('data-id')
          if (!id) return
          const kind = target.classList.contains('react-flow__node')
            ? 'node'
            : target.classList.contains('react-flow__edge')
              ? 'edge'
              : null
          if (!kind) return
          onSelect(kind === 'node' ? { kind, nodeId: id } : { kind, edgeId: id })
          // Selecting an edge reorders the edges, and moving a focused DOM
          // node drops its focus: put it back for the next few frames, until
          // React Flow's store has caught up.
          let frames = 8
          const keepFocus = () => {
            const again = document.querySelector<HTMLElement | SVGElement>(
              `.react-flow__${kind}[data-id="${CSS.escape(id)}"]`,
            )
            if (again && document.activeElement === document.body) again.focus()
            if (--frames > 0) requestAnimationFrame(keepFocus)
          }
          requestAnimationFrame(keepFocus)
        }}
        proOptions={{ hideAttribution: false }}
      >
        <Background variant={BackgroundVariant.Dots} gap={22} size={1} color="#1d1d20" />
        <Controls showInteractive={false} />
        <FocusSelected nodeId={selectedNodeId} wide={wide} />
        <RefitOnPanel panelOpen={panelOpen} padding={padding} />
      </ReactFlow>
    </FlowCallbacksProvider>
  )
}
