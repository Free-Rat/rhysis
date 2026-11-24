/**
 * Client for the rhysis server API (ADR-0005 phase 2). Same-origin: the server
 * serves the UI and the API together.
 */

import { parseBundle, type Bundle, type JsonValue } from './types'

export type RunSummary = {
  id: string
  /** The graph version this run executed: a hash string, or an object with one. */
  graph: string
  inputs: Record<string, JsonValue>
  status: 'running' | 'ok' | 'failed'
  outputs?: { port: string; data: JsonValue }[]
  error?: string
  link?: string
}

export class ApiError extends Error {
  readonly status: number

  constructor(message: string, status: number) {
    super(message)
    this.name = 'ApiError'
    this.status = status
  }
}

async function request(path: string, init?: RequestInit): Promise<unknown> {
  return (await requestWithHeaders(path, init)).body
}

async function requestWithHeaders(
  path: string,
  init?: RequestInit,
): Promise<{ body: unknown; headers: Headers }> {
  let response: Response
  try {
    response = await fetch(path, {
      headers: { Accept: 'application/json' },
      ...init,
    })
  } catch (error) {
    throw new ApiError(
      `cannot reach the rhysis server (${error instanceof Error ? error.message : String(error)})`,
      0,
    )
  }
  const text = await response.text()
  let body: unknown = undefined
  if (text) {
    try {
      body = JSON.parse(text)
    } catch {
      body = text
    }
  }
  if (!response.ok) {
    const errors = typeof body === 'object' && body !== null && 'errors' in body
      ? (body as { errors: { message?: string }[] }).errors : undefined
    const detail = Array.isArray(errors) ? errors.map(error => error.message ?? 'Validation failed').join('; ') :
      typeof body === 'object' && body !== null && 'error' in body
        ? String((body as { error: unknown }).error)
        : typeof body === 'string' && body
          ? body
          : response.statusText
    throw new ApiError(`${response.status}: ${detail}`, response.status)
  }
  return { body, headers: response.headers }
}

function graphHashOf(graph: unknown): string {
  if (typeof graph === 'string') return graph
  if (typeof graph === 'object' && graph !== null) {
    const record = graph as { hash?: unknown; id?: unknown }
    if (typeof record.hash === 'string') return record.hash
    if (typeof record.id === 'string') return record.id
  }
  throw new ApiError('run response has no graph hash', 502)
}

/**
 * Response header by which a server marks a graph view-only: its value is the
 * reason, shown instead of the run form. rhysis-server never sends it; the
 * mock API (scripts/mock-server.mjs) does for its VM spec demo.
 */
export const VIEW_ONLY_HEADER = 'X-Rhysis-View-Only'

export async function fetchGraphBundle(
  graphId: string,
): Promise<{ bundle: Bundle; viewOnly?: string }> {
  const { body, headers } = await requestWithHeaders(`/graphs/${encodeURIComponent(graphId)}`)
  const viewOnly = headers.get(VIEW_ONLY_HEADER) ?? undefined
  return { bundle: parseBundle(body), ...(viewOnly ? { viewOnly } : {}) }
}

export async function fetchRun(runId: string): Promise<RunSummary> {
  const body = (await request(`/runs/${encodeURIComponent(runId)}`)) as Record<string, unknown>
  return {
    id: String(body.id ?? runId),
    graph: graphHashOf(body.graph),
    inputs: (body.inputs as Record<string, JsonValue>) ?? {},
    status: (body.status as RunSummary['status']) ?? 'running',
    outputs: body.outputs as RunSummary['outputs'],
    error: typeof body.error === 'string' ? body.error : undefined,
    link: typeof body.link === 'string' ? body.link : undefined,
  }
}

export async function startRun(
  graphId: string,
  inputs: Record<string, JsonValue>,
): Promise<{ id: string; link: string }> {
  const body = (await request(`/graphs/${encodeURIComponent(graphId)}/runs`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ inputs }),
  })) as Record<string, unknown>
  if (typeof body.id !== 'string') {
    throw new ApiError('run response has no id', 502)
  }
  return { id: body.id, link: typeof body.link === 'string' ? body.link : `/runs/${body.id}/view` }
}

export function runEventsUrl(runId: string): string {
  return `/runs/${encodeURIComponent(runId)}/events`
}
