// Upstream client for GitHub Copilot. Two surfaces:
//   - postChat:      POST /chat/completions  (OpenAI-style)
//   - postResponses: POST /responses         (OpenAI Responses API, GPT-5 family)
//
// Both return either a parsed JSON body (non-streaming) or the raw SSE
// Response (streaming) — the caller decides whether to forward the stream
// untouched (OpenAI clients) or translate it (Anthropic clients).

import { COPILOT_BASE_URL, copilotHeaders, getCopilotToken } from "./auth"
import { log } from "./log"
import type { ModelSpec } from "./models"

export interface UpstreamOptions {
  // Set when any message contains image content. Copilot requires this header
  // to be opted in, otherwise it 400s.
  vision?: boolean
  // Hint to Copilot about who initiated this turn. "agent" for follow-ups with
  // prior assistant/tool messages, "user" for fresh turns.
  initiator?: "user" | "agent"
}

function extraHeaders(opts: UpstreamOptions): Record<string, string> {
  const h: Record<string, string> = {}
  if (opts.vision) h["copilot-vision-request"] = "true"
  h["x-initiator"] = opts.initiator ?? "user"
  return h
}

async function postUpstream(
  url: string,
  body: unknown,
  opts: UpstreamOptions,
): Promise<Response> {
  const token = await getCopilotToken()
  const headers = { ...copilotHeaders(token), ...extraHeaders(opts) }
  const start = Date.now()
  const res = await fetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  })
  log.debug("upstream", { url, status: res.status, ms: Date.now() - start })
  if (!res.ok) {
    const text = await res.text().catch(() => "")
    const err = new Error(`upstream ${res.status}: ${text.slice(0, 500)}`) as Error & {
      status?: number
      body?: string
    }
    err.status = res.status
    err.body = text
    throw err
  }
  return res
}

export function postChat(body: unknown, opts: UpstreamOptions = {}): Promise<Response> {
  return postUpstream(`${COPILOT_BASE_URL}/chat/completions`, body, opts)
}

export function postResponses(body: unknown, opts: UpstreamOptions = {}): Promise<Response> {
  return postUpstream(`${COPILOT_BASE_URL}/responses`, body, opts)
}

// Normalize the token-limit parameter for a given model. Reasoning models on
// Copilot reject `max_tokens` and require `max_completion_tokens`; the
// Responses API uses `max_output_tokens`.
export function applyTokenLimit(
  body: Record<string, unknown>,
  spec: ModelSpec,
  requested: number | undefined,
): void {
  if (requested == null) return
  if (spec.endpoint === "responses") {
    body.max_output_tokens = requested
    delete body.max_tokens
    delete body.max_completion_tokens
    return
  }
  if (spec.tokenParam === "max_completion_tokens") {
    body.max_completion_tokens = requested
    delete body.max_tokens
  } else {
    body.max_tokens = requested
    delete body.max_completion_tokens
  }
}
