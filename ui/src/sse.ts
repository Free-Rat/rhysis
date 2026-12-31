/**
 * Live run events over Server-Sent Events (ADR-0005). The server numbers every
 * event with its zero-based line offset in events.jsonl as the SSE `id`, and
 * the browser's EventSource replays the same stream with Last-Event-ID on
 * reconnect, so live and replay share one code path.
 */

import { isEvent, type Event } from './types'

export type EventHandler = (event: Event, offset: number) => void

export function openRunEvents(
  runId: string,
  onEvent: EventHandler,
  onError: (reconnecting: boolean) => void,
): EventSource {
  const source = new EventSource(`/runs/${encodeURIComponent(runId)}/events`)
  source.onmessage = (message) => {
    let payload: unknown
    try {
      payload = JSON.parse(message.data)
    } catch {
      return
    }
    if (!isEvent(payload)) return
    const offset = message.lastEventId === '' ? -1 : Number.parseInt(message.lastEventId, 10)
    onEvent(payload, Number.isFinite(offset) ? offset : -1)
  }
  // The browser gives up when the server refuses the stream, e.g. with a 401.
  source.onerror = () => onError(source.readyState !== EventSource.CLOSED)
  return source
}
