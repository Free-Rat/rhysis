import {
  Background,
  BackgroundVariant,
  Controls,
  ReactFlow,
  useReactFlow,
  type Edge,
  type FitViewOptions,
  type Node,
} from '@xyflow/react'
import '@xyflow/react/dist/style.css'
import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from 'react'
import { type FlowElements, type Selection } from '../flow'
import { FlowCallbacksProvider, nodeTypes } from './NodeCard'

/** Room the side panel takes on a wide window (its width plus margin). */
const PANEL_ROOM = 392
/** At or below this width the panel is a bottom sheet (keep in step with styles.css). */
const NARROW_QUERY = '(max-width: 900px)'
/** The share of the canvas height the bottom sheet may cover. */
const SHEET_SHARE = 0.52

type Props = {
  elements: FlowElements
  onSelect: (selection: Selection) => void
  /** Bumps when a fresh layout arrives; remounting refits the view. */
  layoutEpoch: number
  /** The details panel floats over the canvas; the fit view leaves room. */
  panelOpen: boolean
}

type Padding = FitViewOptions['padding']

const px = (n: number): `${number}px` => `${Math.round(n)}px`

function matchesNarrow(): boolean {
  return typeof window.matchMedia === 'function' && window.matchMedia(NARROW_QUERY).matches
}

/** Whether the window is narrow enough for the bottom-sheet panel, kept current on resize. */
function useNarrow(): boolean {
  const [narrow, setNarrow] = useState(matchesNarrow)
  useEffect(() => {
    if (typeof window.matchMedia !== 'function') return
    const query = window.matchMedia(NARROW_QUERY)
    const update = () => setNarrow(query.matches)
    update()
    query.addEventListener('change', update)
    return () => query.removeEventListener('change', update)
  }, [])
  return narrow
}

/**
 * Fit padding that keeps the graph clear of the panel: the right side on a wide
 * window, the lower half on a narrow one (where the panel is a bottom sheet).
 */
function fitPadding(narrow: boolean, panelOpen: boolean): Padding {
  if (narrow) {
    return {
      top: 0.12,
      left: 0.08,
      right: 0.08,
      bottom: panelOpen ? px(window.innerHeight * SHEET_SHARE) : 0.18,
    }
  }
  return { top: 0.12, left: 0.08, bottom: 0.18, right: panelOpen ? px(PANEL_ROOM) : 0.08 }
}

/**
 * Refits the view when the panel opens or closes (or the window crosses the
 * narrow breakpoint) on the same canvas: remounting it would drop keyboard
 * focus and an ongoing drag.
 */
function RefitOnPanel({ panelOpen, narrow, padding }: { panelOpen: boolean; narrow: boolean; padding: Padding }) {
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
  }, [panelOpen, narrow, fitView])
  return null
}

export function GraphCanvas({ elements, onSelect, layoutEpoch, panelOpen }: Props) {
  const select = useCallback((next: Selection) => onSelect(next), [onSelect])
  const narrow = useNarrow()
  const padding = fitPadding(narrow, panelOpen)

  // Keyboard route into the details: Enter or Space on a focused node or edge
  // wrapper. React Flow's own keyboard selection does not reach the panel.
  const onKeyDown = useCallback(
    (event: KeyboardEvent) => {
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
        if (document.activeElement !== target && document.activeElement !== document.body) return
        const again = document.querySelector<HTMLElement | SVGElement>(
          `.react-flow__${kind}[data-id="${CSS.escape(id)}"]`,
        )
        if (again && document.activeElement === document.body) again.focus()
        if (--frames > 0) requestAnimationFrame(keepFocus)
      }
      requestAnimationFrame(keepFocus)
    },
    [onSelect],
  )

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
        onKeyDown={onKeyDown}
        proOptions={{ hideAttribution: false }}
      >
        <Background variant={BackgroundVariant.Dots} gap={22} size={1} color="#1d1d20" />
        <Controls showInteractive={false} />
        <RefitOnPanel panelOpen={panelOpen} narrow={narrow} padding={padding} />
      </ReactFlow>
    </FlowCallbacksProvider>
  )
}
