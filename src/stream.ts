// Streaming translators.
//
// Upstream Copilot returns SSE in either:
//   - OpenAI chat/completions format (chunks with choices[].delta)
//   - OpenAI Responses format       (events: response.created, response.output_text.delta, ...)
//
// We re-emit as Anthropic Messages streaming events:
//   message_start → content_block_start → content_block_delta* → content_block_stop
//   → message_delta → message_stop
//
// Tool calls become a separate content block with input_json_delta updates.

// ---------- SSE plumbing ----------

const ENCODER = new TextEncoder()
const DECODER = new TextDecoder()

export interface SSEEvent {
  event?: string
  data: string
}

export type TokenObserver = (text: string) => void

// Parse a Web ReadableStream of bytes into a generator of SSE events.
export async function* parseSSE(body: ReadableStream<Uint8Array> | null): AsyncGenerator<SSEEvent> {
  if (!body) return
  const reader = body.getReader()
  let buf = ""
  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      buf += DECODER.decode(value, { stream: true })
      let idx: number
      while ((idx = buf.indexOf("\n\n")) >= 0) {
        const raw = buf.slice(0, idx)
        buf = buf.slice(idx + 2)
        const ev = parseEvent(raw)
        if (ev) yield ev
      }
    }
    if (buf.trim()) {
      const ev = parseEvent(buf)
      if (ev) yield ev
    }
  } finally {
    reader.releaseLock()
  }
}

function parseEvent(raw: string): SSEEvent | null {
  let event: string | undefined
  const dataLines: string[] = []
  for (const line of raw.split("\n")) {
    if (line.startsWith(":")) continue // comment / keepalive
    if (line.startsWith("event:")) event = line.slice(6).trim()
    else if (line.startsWith("data:")) dataLines.push(line.slice(5).trimStart())
  }
  if (dataLines.length === 0) return null
  return { event, data: dataLines.join("\n") }
}

// Emit a single Anthropic SSE event onto a writer.
export function writeAnthropicEvent(
  controller: ReadableStreamDefaultController<Uint8Array>,
  event: string,
  data: unknown,
): void {
  const chunk = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
  controller.enqueue(ENCODER.encode(chunk))
}

// ---------- OpenAI chat-stream → Anthropic events ----------

interface ChatChunk {
  id?: string
  model?: string
  choices?: Array<{
    delta: {
      role?: string
      content?: string | null
      tool_calls?: Array<{
        index: number
        id?: string
        type?: string
        function?: { name?: string; arguments?: string }
      }>
    }
    finish_reason?: string | null
  }>
  usage?: { prompt_tokens?: number; completion_tokens?: number }
}

const STOP_REASON_MAP: Record<string, string> = {
  stop: "end_turn",
  length: "max_tokens",
  tool_calls: "tool_use",
  function_call: "tool_use",
  content_filter: "stop_sequence",
}

interface BlockState {
  type: "text" | "tool_use"
  index: number
  toolCallIndex?: number // for tool_use, the upstream chat tool_call index
}

export function translateChatStream(
  upstream: ReadableStream<Uint8Array> | null,
  requestedModel: string,
  onTokenText?: TokenObserver,
): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    async start(controller) {
      let messageStarted = false
      let nextIndex = 0
      let textBlock: BlockState | null = null
      const toolBlocks = new Map<number, BlockState>() // chat tool_call_index → block
      let stopReason = "end_turn"
      let inputTokens = 0
      let outputTokens = 0
      let messageId = `msg_${crypto.randomUUID().replace(/-/g, "").slice(0, 24)}`

      const startMessage = () => {
        if (messageStarted) return
        messageStarted = true
        writeAnthropicEvent(controller, "message_start", {
          type: "message_start",
          message: {
            id: messageId,
            type: "message",
            role: "assistant",
            model: requestedModel,
            content: [],
            stop_reason: null,
            stop_sequence: null,
            usage: { input_tokens: 0, output_tokens: 0 },
          },
        })
      }

      const ensureTextBlock = () => {
        if (textBlock) return textBlock
        startMessage()
        const idx = nextIndex++
        textBlock = { type: "text", index: idx }
        writeAnthropicEvent(controller, "content_block_start", {
          type: "content_block_start",
          index: idx,
          content_block: { type: "text", text: "" },
        })
        return textBlock
      }

      const ensureToolBlock = (
        tcIndex: number,
        id: string | undefined,
        name: string | undefined,
      ) => {
        let blk = toolBlocks.get(tcIndex)
        if (blk) return blk
        startMessage()
        // Close text block before starting tool blocks (Anthropic convention)
        if (textBlock) {
          writeAnthropicEvent(controller, "content_block_stop", {
            type: "content_block_stop", index: textBlock.index,
          })
          textBlock = null
        }
        const idx = nextIndex++
        blk = { type: "tool_use", index: idx, toolCallIndex: tcIndex }
        toolBlocks.set(tcIndex, blk)
        writeAnthropicEvent(controller, "content_block_start", {
          type: "content_block_start",
          index: idx,
          content_block: {
            type: "tool_use",
            id: id ?? `toolu_${crypto.randomUUID().replace(/-/g, "").slice(0, 24)}`,
            name: name ?? "",
            input: {},
          },
        })
        return blk
      }

      try {
        for await (const ev of parseSSE(upstream)) {
          if (ev.data === "[DONE]") break
          let chunk: ChatChunk
          try { chunk = JSON.parse(ev.data) } catch { continue }
          if (chunk.id && !messageStarted) messageId = chunk.id
          if (chunk.usage) {
            if (chunk.usage.prompt_tokens) inputTokens = chunk.usage.prompt_tokens
            if (chunk.usage.completion_tokens) outputTokens = chunk.usage.completion_tokens
          }
          const choice = chunk.choices?.[0]
          if (!choice) continue
          const d = choice.delta ?? {}
          if (typeof d.content === "string" && d.content.length > 0) {
            const blk = ensureTextBlock()
            onTokenText?.(d.content)
            writeAnthropicEvent(controller, "content_block_delta", {
              type: "content_block_delta", index: blk.index,
              delta: { type: "text_delta", text: d.content },
            })
          }
          for (const tc of d.tool_calls ?? []) {
            const tcIndex = tc.index ?? 0
            const blk = ensureToolBlock(tcIndex, tc.id, tc.function?.name)
            const args = tc.function?.arguments
            if (args) {
              onTokenText?.(args)
              writeAnthropicEvent(controller, "content_block_delta", {
                type: "content_block_delta", index: blk.index,
                delta: { type: "input_json_delta", partial_json: args },
              })
            }
          }
          if (choice.finish_reason) {
            stopReason = STOP_REASON_MAP[choice.finish_reason] ?? "end_turn"
          }
        }

        startMessage()
        const finalTextBlock = textBlock as BlockState | null
        if (finalTextBlock) {
          writeAnthropicEvent(controller, "content_block_stop", {
            type: "content_block_stop", index: finalTextBlock.index,
          })
        }
        for (const blk of toolBlocks.values()) {
          writeAnthropicEvent(controller, "content_block_stop", {
            type: "content_block_stop", index: blk.index,
          })
        }
        writeAnthropicEvent(controller, "message_delta", {
          type: "message_delta",
          delta: { stop_reason: stopReason, stop_sequence: null },
          usage: { input_tokens: inputTokens, output_tokens: outputTokens },
        })
        writeAnthropicEvent(controller, "message_stop", { type: "message_stop" })
        controller.close()
      } catch (err) {
        writeAnthropicEvent(controller, "error", {
          type: "error",
          error: { type: "api_error", message: (err as Error).message },
        })
        controller.close()
      }
    },
  })
}

// ---------- OpenAI Responses stream → Anthropic events ----------

// We don't enumerate every Responses event — just the ones that carry text or
// function-call payload changes. Unknown events are ignored.
//
// Important: Copilot's /responses endpoint rotates `item_id` between events
// (server-side encrypted blobs differ per chunk). We MUST correlate by
// `output_index` instead of `item_id`. We also drop `reasoning` items —
// they're internal chain-of-thought we don't surface to the Anthropic client.
interface RespStreamEvent {
  type: string
  response?: { id?: string; usage?: { input_tokens?: number; output_tokens?: number } }
  item?: {
    id?: string
    type?: string
    name?: string
    call_id?: string
    arguments?: string
    content?: Array<{ type: string; text?: string }>
  }
  output_index?: number
  item_id?: string
  delta?: string
  arguments?: string
}

export function translateResponsesStream(
  upstream: ReadableStream<Uint8Array> | null,
  requestedModel: string,
  onTokenText?: TokenObserver,
): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    async start(controller) {
      let messageStarted = false
      let messageId = `msg_${crypto.randomUUID().replace(/-/g, "").slice(0, 24)}`
      let nextIndex = 0
      // Map output_index → block info. item_id is unstable on Copilot, output_index is stable.
      const blocks = new Map<number, { type: "text" | "tool_use" | "skip"; index: number }>()
      let stopReason = "end_turn"
      let inputTokens = 0
      let outputTokens = 0

      const startMessage = () => {
        if (messageStarted) return
        messageStarted = true
        writeAnthropicEvent(controller, "message_start", {
          type: "message_start",
          message: {
            id: messageId, type: "message", role: "assistant", model: requestedModel,
            content: [], stop_reason: null, stop_sequence: null,
            usage: { input_tokens: 0, output_tokens: 0 },
          },
        })
      }

      try {
        for await (const ev of parseSSE(upstream)) {
          if (ev.data === "[DONE]") break
          let e: RespStreamEvent
          try { e = JSON.parse(ev.data) } catch { continue }
          const t = e.type ?? ev.event ?? ""

          if (t === "response.created" && e.response?.id) {
            messageId = e.response.id
            startMessage()
            continue
          }

          if (t === "response.output_item.added" && e.item && e.output_index != null) {
            const oi = e.output_index
            if (e.item.type === "message") {
              startMessage()
              const idx = nextIndex++
              blocks.set(oi, { type: "text", index: idx })
              writeAnthropicEvent(controller, "content_block_start", {
                type: "content_block_start", index: idx,
                content_block: { type: "text", text: "" },
              })
            } else if (e.item.type === "function_call") {
              startMessage()
              const idx = nextIndex++
              blocks.set(oi, { type: "tool_use", index: idx })
              writeAnthropicEvent(controller, "content_block_start", {
                type: "content_block_start", index: idx,
                content_block: {
                  type: "tool_use",
                  id: e.item.call_id ?? `toolu_${oi}`,
                  name: e.item.name ?? "",
                  input: {},
                },
              })
            } else {
              // reasoning or other — skip but record so deltas don't blow up
              blocks.set(oi, { type: "skip", index: -1 })
            }
            continue
          }

          if (t === "response.output_text.delta" && e.output_index != null && typeof e.delta === "string") {
            const blk = blocks.get(e.output_index)
            if (blk && blk.type === "text") {
              onTokenText?.(e.delta)
              writeAnthropicEvent(controller, "content_block_delta", {
                type: "content_block_delta", index: blk.index,
                delta: { type: "text_delta", text: e.delta },
              })
            }
            continue
          }

          if (t === "response.function_call_arguments.delta" && e.output_index != null && typeof e.delta === "string") {
            const blk = blocks.get(e.output_index)
            if (blk && blk.type === "tool_use") {
              onTokenText?.(e.delta)
              writeAnthropicEvent(controller, "content_block_delta", {
                type: "content_block_delta", index: blk.index,
                delta: { type: "input_json_delta", partial_json: e.delta },
              })
            }
            continue
          }

          if (t === "response.output_item.done" && e.output_index != null) {
            const blk = blocks.get(e.output_index)
            if (blk && blk.type !== "skip") {
              writeAnthropicEvent(controller, "content_block_stop", {
                type: "content_block_stop", index: blk.index,
              })
              if (blk.type === "tool_use") stopReason = "tool_use"
            }
            continue
          }

          if (t === "response.completed" && e.response) {
            if (e.response.usage) {
              inputTokens = e.response.usage.input_tokens ?? inputTokens
              outputTokens = e.response.usage.output_tokens ?? outputTokens
            }
            continue
          }
        }

        startMessage()
        writeAnthropicEvent(controller, "message_delta", {
          type: "message_delta",
          delta: { stop_reason: stopReason, stop_sequence: null },
          usage: { input_tokens: inputTokens, output_tokens: outputTokens },
        })
        writeAnthropicEvent(controller, "message_stop", { type: "message_stop" })
        controller.close()
      } catch (err) {
        writeAnthropicEvent(controller, "error", {
          type: "error",
          error: { type: "api_error", message: (err as Error).message },
        })
        controller.close()
      }
    },
  })
}
