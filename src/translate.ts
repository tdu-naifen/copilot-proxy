// Anthropic <-> OpenAI translation.
//
// Two directions of conversion happen here:
//   1. Anthropic /v1/messages request  → OpenAI chat/completions OR Responses request
//   2. OpenAI response/stream          → Anthropic /v1/messages response/stream
//
// The Anthropic format is content-block based (text, image, tool_use,
// tool_result, thinking). OpenAI chat/completions is mostly flat strings + a
// separate `tool_calls` array on the assistant message. The Responses API is
// item-based (message / function_call / function_call_output / reasoning).
//
// We handle the common subset that Claude Code actually uses:
//   - text + image (base64 data URL)
//   - tool_use / tool_result round-trips
//   - system prompt (string or block array)
//   - streaming
// Thinking blocks are folded into text (or dropped on the input side) — we
// don't try to round-trip reasoning content across providers.

import type { ModelSpec } from "./models"

// ---------- Anthropic request types (the subset we care about) ----------

export interface AnthropicTextBlock { type: "text"; text: string }
export interface AnthropicImageBlock {
  type: "image"
  source: { type: "base64"; media_type: string; data: string } | { type: "url"; url: string }
}
export interface AnthropicToolUseBlock {
  type: "tool_use"; id: string; name: string; input: unknown
}
export interface AnthropicToolResultBlock {
  type: "tool_result"
  tool_use_id: string
  content: string | Array<AnthropicTextBlock | AnthropicImageBlock>
  is_error?: boolean
}
export interface AnthropicThinkingBlock { type: "thinking"; thinking: string }

export type AnthropicContentBlock =
  | AnthropicTextBlock
  | AnthropicImageBlock
  | AnthropicToolUseBlock
  | AnthropicToolResultBlock
  | AnthropicThinkingBlock

export interface AnthropicMessage {
  role: "user" | "assistant"
  content: string | AnthropicContentBlock[]
}

export interface AnthropicTool {
  name: string
  description?: string
  input_schema: Record<string, unknown>
}

export interface AnthropicRequest {
  model: string
  max_tokens: number
  messages: AnthropicMessage[]
  system?: string | AnthropicTextBlock[]
  tools?: AnthropicTool[]
  tool_choice?: { type: "auto" | "any" | "none" } | { type: "tool"; name: string }
  temperature?: number
  top_p?: number
  stop_sequences?: string[]
  stream?: boolean
  metadata?: Record<string, unknown>
}

// ---------- Helpers ----------

function asBlocks(content: AnthropicMessage["content"]): AnthropicContentBlock[] {
  if (typeof content === "string") return [{ type: "text", text: content }]
  return content
}

function systemToString(system: AnthropicRequest["system"]): string | undefined {
  if (!system) return undefined
  if (typeof system === "string") return system
  return system.map((b) => b.text).join("\n\n")
}

function imageToDataUrl(img: AnthropicImageBlock): string {
  if (img.source.type === "base64") {
    return `data:${img.source.media_type};base64,${img.source.data}`
  }
  return img.source.url
}

// Detect whether any content block carries an image — used to set the
// `copilot-vision-request` upstream header.
export function hasImages(req: AnthropicRequest): boolean {
  for (const m of req.messages) {
    for (const b of asBlocks(m.content)) {
      if (b.type === "image") return true
      if (b.type === "tool_result" && Array.isArray(b.content)) {
        for (const inner of b.content) if (inner.type === "image") return true
      }
    }
  }
  return false
}

// Anthropic allows tool_result blocks under role:"user" intermixed with user
// text. OpenAI requires tool messages to come *immediately after* the
// assistant message that made the call. We split each user turn so tool
// results emerge as their own messages first.
function splitToolResults(blocks: AnthropicContentBlock[]): {
  toolResults: AnthropicToolResultBlock[]
  rest: Exclude<AnthropicContentBlock, AnthropicToolResultBlock | AnthropicThinkingBlock>[]
} {
  const toolResults: AnthropicToolResultBlock[] = []
  const rest: Exclude<AnthropicContentBlock, AnthropicToolResultBlock | AnthropicThinkingBlock>[] = []
  for (const b of blocks) {
    if (b.type === "tool_result") toolResults.push(b)
    else if (b.type === "thinking") continue // drop on input
    else rest.push(b)
  }
  return { toolResults, rest }
}

// ---------- Anthropic → OpenAI chat/completions request ----------

interface OAIChatMessage {
  role: "system" | "user" | "assistant" | "tool"
  content?: string | Array<{ type: "text"; text: string } | { type: "image_url"; image_url: { url: string } }>
  tool_calls?: Array<{ id: string; type: "function"; function: { name: string; arguments: string } }>
  tool_call_id?: string
  name?: string
}

function userBlocksToOAIContent(
  blocks: Exclude<AnthropicContentBlock, AnthropicToolResultBlock | AnthropicThinkingBlock>[],
): OAIChatMessage["content"] {
  // If only text, return a plain string — broader upstream compatibility.
  if (blocks.every((b) => b.type === "text")) {
    return (blocks as AnthropicTextBlock[]).map((b) => b.text).join("")
  }
  return blocks.map((b) => {
    if (b.type === "text") return { type: "text" as const, text: b.text }
    if (b.type === "image") return { type: "image_url" as const, image_url: { url: imageToDataUrl(b) } }
    // tool_use cannot appear on user role — but assistant path handles it
    return { type: "text" as const, text: "" }
  })
}

function toolResultToOAI(tr: AnthropicToolResultBlock): OAIChatMessage {
  let text: string
  if (typeof tr.content === "string") text = tr.content
  else text = tr.content.map((c) => (c.type === "text" ? c.text : "[image]")).join("\n")
  return { role: "tool", tool_call_id: tr.tool_use_id, content: text }
}

export function anthropicToChat(req: AnthropicRequest, spec: ModelSpec): {
  body: Record<string, unknown>
  hasAssistantOrTool: boolean
} {
  const messages: OAIChatMessage[] = []
  const sys = systemToString(req.system)
  if (sys) messages.push({ role: "system", content: sys })

  let hasAssistantOrTool = false

  for (const m of req.messages) {
    const blocks = asBlocks(m.content)
    if (m.role === "user") {
      const { toolResults, rest } = splitToolResults(blocks)
      // Tool results first (they reference the *previous* assistant turn).
      for (const tr of toolResults) {
        messages.push(toolResultToOAI(tr))
        hasAssistantOrTool = true
      }
      if (rest.length > 0) {
        messages.push({ role: "user", content: userBlocksToOAIContent(rest) })
      }
    } else {
      // assistant
      hasAssistantOrTool = true
      const textParts: string[] = []
      const toolCalls: NonNullable<OAIChatMessage["tool_calls"]> = []
      for (const b of blocks) {
        if (b.type === "text") textParts.push(b.text)
        else if (b.type === "thinking") {
          // drop — we don't replay our own reasoning back to the model
        } else if (b.type === "tool_use") {
          toolCalls.push({
            id: b.id,
            type: "function",
            function: { name: b.name, arguments: JSON.stringify(b.input ?? {}) },
          })
        }
      }
      const msg: OAIChatMessage = { role: "assistant" }
      const joined = textParts.join("")
      if (joined) msg.content = joined
      if (toolCalls.length > 0) msg.tool_calls = toolCalls
      // assistant message must have at least one of content/tool_calls
      if (!msg.content && !msg.tool_calls) msg.content = ""
      messages.push(msg)
    }
  }

  const body: Record<string, unknown> = {
    model: spec.id,
    messages,
    stream: req.stream ?? false,
  }
  if (req.temperature != null) body.temperature = req.temperature
  if (req.top_p != null) body.top_p = req.top_p
  if (req.stop_sequences) body.stop = req.stop_sequences
  if (req.tools && req.tools.length > 0) {
    body.tools = req.tools.map((t) => ({
      type: "function",
      function: { name: t.name, description: t.description, parameters: t.input_schema },
    }))
  }
  if (req.tool_choice) {
    if (req.tool_choice.type === "auto") body.tool_choice = "auto"
    else if (req.tool_choice.type === "none") body.tool_choice = "none"
    else if (req.tool_choice.type === "any") body.tool_choice = "required"
    else if (req.tool_choice.type === "tool") {
      body.tool_choice = { type: "function", function: { name: req.tool_choice.name } }
    }
  }

  return { body, hasAssistantOrTool }
}

// ---------- Anthropic → OpenAI Responses request ----------

type RespInputItem =
  | {
      type: "message"
      role: "user" | "assistant" | "system" | "developer"
      content: Array<
        | { type: "input_text"; text: string }
        | { type: "input_image"; image_url: string }
        | { type: "output_text"; text: string }
      >
    }
  | { type: "function_call"; call_id: string; name: string; arguments: string }
  | { type: "function_call_output"; call_id: string; output: string }

export function anthropicToResponses(req: AnthropicRequest, spec: ModelSpec, effort?: string): {
  body: Record<string, unknown>
  hasAssistantOrTool: boolean
} {
  const input: RespInputItem[] = []
  let hasAssistantOrTool = false

  for (const m of req.messages) {
    const blocks = asBlocks(m.content)
    if (m.role === "user") {
      const { toolResults, rest } = splitToolResults(blocks)
      for (const tr of toolResults) {
        let text: string
        if (typeof tr.content === "string") text = tr.content
        else text = tr.content.map((c) => (c.type === "text" ? c.text : "[image]")).join("\n")
        input.push({ type: "function_call_output", call_id: tr.tool_use_id, output: text })
        hasAssistantOrTool = true
      }
      if (rest.length > 0) {
        input.push({
          type: "message",
          role: "user",
          content: rest.map((b) => {
            if (b.type === "text") return { type: "input_text" as const, text: b.text }
            if (b.type === "image") return { type: "input_image" as const, image_url: imageToDataUrl(b) }
            return { type: "input_text" as const, text: "" }
          }),
        })
      }
    } else {
      hasAssistantOrTool = true
      const textParts: string[] = []
      const toolCalls: Array<{ id: string; name: string; args: string }> = []
      for (const b of blocks) {
        if (b.type === "text") textParts.push(b.text)
        else if (b.type === "tool_use") {
          toolCalls.push({ id: b.id, name: b.name, args: JSON.stringify(b.input ?? {}) })
        }
      }
      if (textParts.length > 0) {
        input.push({
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: textParts.join("") }],
        })
      }
      for (const tc of toolCalls) {
        input.push({ type: "function_call", call_id: tc.id, name: tc.name, arguments: tc.args })
      }
    }
  }

  const body: Record<string, unknown> = {
    model: spec.id,
    input,
    stream: req.stream ?? false,
  }
  const sys = systemToString(req.system)
  if (sys) body.instructions = sys
  if (req.temperature != null) body.temperature = req.temperature
  if (req.top_p != null) body.top_p = req.top_p
  if (req.tools && req.tools.length > 0) {
    body.tools = req.tools.map((t) => ({
      type: "function",
      name: t.name,
      description: t.description,
      parameters: t.input_schema,
    }))
  }
  if (req.tool_choice) {
    if (req.tool_choice.type === "auto") body.tool_choice = "auto"
    else if (req.tool_choice.type === "none") body.tool_choice = "none"
    else if (req.tool_choice.type === "any") body.tool_choice = "required"
    else if (req.tool_choice.type === "tool") {
      body.tool_choice = { type: "function", name: req.tool_choice.name }
    }
  }
  if (effort && spec.reasoning && spec.reasoning.includes(effort as never)) {
    body.reasoning = { effort }
  }

  return { body, hasAssistantOrTool }
}

// ---------- OpenAI chat response → Anthropic Messages response (non-stream) ----------

interface OAIChatChoice {
  index: number
  message: {
    role: string
    content: string | null
    tool_calls?: Array<{ id: string; type: string; function: { name: string; arguments: string } }>
  }
  finish_reason: string
}

interface OAIChatResponse {
  id: string
  model: string
  choices: OAIChatChoice[]
  usage?: { prompt_tokens?: number; completion_tokens?: number }
}

const STOP_REASON_MAP: Record<string, string> = {
  stop: "end_turn",
  length: "max_tokens",
  tool_calls: "tool_use",
  function_call: "tool_use",
  content_filter: "stop_sequence",
}

export function chatToAnthropicResponse(oai: OAIChatResponse, requestedModel: string): unknown {
  const choice = oai.choices[0]
  if (!choice) throw new Error("upstream returned no choices")
  const blocks: AnthropicContentBlock[] = []
  if (choice.message.content) blocks.push({ type: "text", text: choice.message.content })
  for (const tc of choice.message.tool_calls ?? []) {
    let input: unknown = {}
    try { input = JSON.parse(tc.function.arguments || "{}") } catch { input = {} }
    blocks.push({ type: "tool_use", id: tc.id, name: tc.function.name, input })
  }
  return {
    id: oai.id,
    type: "message",
    role: "assistant",
    model: requestedModel,
    content: blocks,
    stop_reason: STOP_REASON_MAP[choice.finish_reason] ?? "end_turn",
    stop_sequence: null,
    usage: {
      input_tokens: oai.usage?.prompt_tokens ?? 0,
      output_tokens: oai.usage?.completion_tokens ?? 0,
    },
  }
}

// ---------- OpenAI Responses → Anthropic Messages response (non-stream) ----------

interface RespOutputItem {
  type: string
  id?: string
  call_id?: string
  name?: string
  arguments?: string
  content?: Array<{ type: string; text?: string }>
}

interface RespResponse {
  id: string
  model: string
  output: RespOutputItem[]
  usage?: { input_tokens?: number; output_tokens?: number }
  status?: string
  incomplete_details?: { reason?: string }
}

export function responsesToAnthropicResponse(r: RespResponse, requestedModel: string): unknown {
  const blocks: AnthropicContentBlock[] = []
  let stopReason = "end_turn"
  for (const item of r.output ?? []) {
    if (item.type === "message" && item.content) {
      const text = item.content.filter((c) => c.type === "output_text").map((c) => c.text ?? "").join("")
      if (text) blocks.push({ type: "text", text })
    } else if (item.type === "function_call") {
      let input: unknown = {}
      try { input = JSON.parse(item.arguments ?? "{}") } catch { input = {} }
      blocks.push({ type: "tool_use", id: item.call_id ?? item.id ?? "call_unknown", name: item.name ?? "", input })
      stopReason = "tool_use"
    } else if (item.type === "reasoning") {
      // skip — don't surface raw reasoning
    }
  }
  if (r.incomplete_details?.reason === "max_output_tokens") stopReason = "max_tokens"
  return {
    id: r.id,
    type: "message",
    role: "assistant",
    model: requestedModel,
    content: blocks,
    stop_reason: stopReason,
    stop_sequence: null,
    usage: {
      input_tokens: r.usage?.input_tokens ?? 0,
      output_tokens: r.usage?.output_tokens ?? 0,
    },
  }
}
