// HTTP server. Hono on Bun. Exposes:
//
//   POST /v1/messages           Anthropic Messages API (for Claude Code etc.)
//   POST /v1/chat/completions   OpenAI Chat Completions (passthrough w/ normalization)
//   GET  /v1/models             list of routable models
//   GET  /healthz               liveness
//
// Auth: this server does not authenticate inbound clients. Bind to 127.0.0.1.

import { Hono } from "hono"
import { applyTokenLimit, postChat, postResponses } from "./copilot"
import { log } from "./log"
import { meterStream, metrics } from "./metrics"
import { listModels, resolveModel } from "./models"
import {
  translateChatStream,
  translateResponsesStream,
} from "./stream"
import {
  type AnthropicRequest,
  anthropicToChat,
  anthropicToResponses,
  chatToAnthropicResponse,
  hasImages,
  responsesToAnthropicResponse,
} from "./translate"

export function createApp(): Hono {
  const app = new Hono()

  app.get("/healthz", (c) => c.json({ ok: true }))

  app.get("/v1/models", (c) => {
    const data = listModels().map((m) => ({
      id: m.id,
      object: "model",
      owned_by: "github-copilot",
      endpoint: m.endpoint,
      vision: m.vision,
      reasoning: m.reasoning,
    }))
    return c.json({ object: "list", data })
  })

  // ----- Anthropic /v1/messages -----
  app.post("/v1/messages", async (c) => {
    let req: AnthropicRequest
    try {
      req = (await c.req.json()) as AnthropicRequest
    } catch {
      return c.json({ type: "error", error: { type: "invalid_request_error", message: "invalid JSON" } }, 400)
    }
    const spec = resolveModel(req.model)
    const stream = req.stream === true
    const effort = (c.req.header("x-reasoning-effort") ?? process.env.DEFAULT_REASONING_EFFORT)?.toLowerCase()
    const vision = hasImages(req)

    log.info("messages", { model: req.model, resolved: spec.id, endpoint: spec.endpoint, stream, vision })
    metrics.requestStart(spec.id)

    try {
      if (spec.endpoint === "responses") {
        const { body, hasAssistantOrTool } = anthropicToResponses(req, spec, effort)
        applyTokenLimit(body, spec, req.max_tokens)
        const upstream = await postResponses(body, { vision, initiator: hasAssistantOrTool ? "agent" : "user" })
        if (stream) {
          const translated = translateResponsesStream(upstream.body as ReadableStream<Uint8Array> | null, req.model)
          return new Response(meterStream(translated, spec.id), { headers: sseHeaders() })
        }
        const data = (await upstream.json()) as Parameters<typeof responsesToAnthropicResponse>[0]
        const out = responsesToAnthropicResponse(data, req.model)
        metrics.addBytes(spec.id, jsonSize(out))
        metrics.requestEnd(spec.id, true)
        return c.json(out)
      } else {
        const { body, hasAssistantOrTool } = anthropicToChat(req, spec)
        applyTokenLimit(body, spec, req.max_tokens)
        if (effort && spec.reasoning && spec.reasoning.includes(effort as never)) {
          ;(body as Record<string, unknown>).reasoning_effort = effort
        }
        const upstream = await postChat(body, { vision, initiator: hasAssistantOrTool ? "agent" : "user" })
        if (stream) {
          const translated = translateChatStream(upstream.body as ReadableStream<Uint8Array> | null, req.model)
          return new Response(meterStream(translated, spec.id), { headers: sseHeaders() })
        }
        const data = (await upstream.json()) as Parameters<typeof chatToAnthropicResponse>[0]
        const out = chatToAnthropicResponse(data, req.model)
        metrics.addBytes(spec.id, jsonSize(out))
        metrics.requestEnd(spec.id, true)
        return c.json(out)
      }
    } catch (err) {
      metrics.requestEnd(spec.id, false)
      return upstreamError(c, err)
    }
  })

  // ----- OpenAI passthrough -----
  app.post("/v1/chat/completions", async (c) => {
    let body: Record<string, unknown>
    try {
      body = (await c.req.json()) as Record<string, unknown>
    } catch {
      return c.json({ error: { message: "invalid JSON", type: "invalid_request_error" } }, 400)
    }
    const modelName = (body.model as string) ?? ""
    const spec = resolveModel(modelName)
    const requested = (body.max_tokens as number | undefined) ?? (body.max_completion_tokens as number | undefined)
    body.model = spec.id

    log.info("chat", { model: modelName, resolved: spec.id, endpoint: spec.endpoint, stream: body.stream === true })
    metrics.requestStart(spec.id)

    try {
      if (spec.endpoint === "responses") {
        // Caller wanted chat/completions semantics but the model only speaks
        // Responses. Refuse rather than silently translate — let the client
        // use /v1/messages or pick a chat-capable model.
        metrics.requestEnd(spec.id, false)
        return c.json(
          { error: { message: `model ${spec.id} requires the /responses endpoint; use /v1/messages or change model`, type: "invalid_request_error" } },
          400,
        )
      }
      applyTokenLimit(body, spec, requested)
      const upstream = await postChat(body, { initiator: "user" })
      if (body.stream === true) {
        return new Response(meterStream(upstream.body as ReadableStream<Uint8Array> | null, spec.id), { headers: sseHeaders() })
      }
      const data = await upstream.json()
      metrics.addBytes(spec.id, jsonSize(data))
      metrics.requestEnd(spec.id, true)
      return c.json(data as Record<string, unknown>)
    } catch (err) {
      metrics.requestEnd(spec.id, false)
      return upstreamError(c, err)
    }
  })

  return app
}

function jsonSize(v: unknown): number {
  try { return JSON.stringify(v).length } catch { return 0 }
}

function sseHeaders(): Record<string, string> {
  return {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache, no-transform",
    connection: "keep-alive",
  }
}

function upstreamError(c: { json: (b: unknown, s?: number) => Response }, err: unknown): Response {
  const e = err as Error & { status?: number; body?: string }
  log.error("upstream error", { message: e.message, status: e.status })
  const status = e.status && e.status >= 400 && e.status < 600 ? e.status : 502
  return c.json(
    { type: "error", error: { type: "upstream_error", message: e.message, body: e.body } },
    status as 400,
  )
}
