// Model capability registry. Each entry describes how to talk to a given model
// on the GitHub Copilot upstream:
//   - endpoint:  "chat" → /chat/completions, "responses" → /responses
//   - tokenParam: "max_tokens" (legacy) or "max_completion_tokens" (reasoning models)
//   - reasoning:  null if not supported, else allowed effort values
//   - vision:     true if the model accepts image inputs
//
// Keep this table conservative — only list models we've actually verified work
// against Copilot. Aliases let `/v1/messages` clients (which often hardcode
// "claude-3-5-sonnet-..." style names) reach a current model.

export type Endpoint = "chat" | "responses"
export type TokenParam = "max_tokens" | "max_completion_tokens"
export type ReasoningEffort = "none" | "low" | "medium" | "high" | "xhigh"

export interface ModelSpec {
  id: string
  endpoint: Endpoint
  tokenParam: TokenParam
  reasoning: readonly ReasoningEffort[] | null
  vision: boolean
  tools: boolean
}

export const MODELS: ModelSpec[] = [
  // GPT-5.x family — must use /responses with max_output_tokens
  { id: "gpt-5.5",       endpoint: "responses", tokenParam: "max_completion_tokens", reasoning: ["none","low","medium","high","xhigh"], vision: true, tools: true },
  { id: "gpt-5.4",       endpoint: "responses", tokenParam: "max_completion_tokens", reasoning: ["low","medium","high","xhigh"], vision: true, tools: true },
  { id: "gpt-5.4-mini",  endpoint: "responses", tokenParam: "max_completion_tokens", reasoning: ["none","low","medium"], vision: true, tools: true },
  { id: "gpt-5.3-codex", endpoint: "responses", tokenParam: "max_completion_tokens", reasoning: ["low","medium","high","xhigh"], vision: false, tools: true },
  { id: "gpt-5.2",       endpoint: "responses", tokenParam: "max_completion_tokens", reasoning: ["low","medium","high","xhigh"], vision: true, tools: true },
  { id: "gpt-5.2-codex", endpoint: "responses", tokenParam: "max_completion_tokens", reasoning: ["low","medium","high","xhigh"], vision: false, tools: true },
  { id: "gpt-5-mini",    endpoint: "responses", tokenParam: "max_completion_tokens", reasoning: ["low","medium","high"], vision: true, tools: true },

  // Legacy GPT — chat/completions, no reasoning
  { id: "gpt-4.1", endpoint: "chat", tokenParam: "max_tokens", reasoning: null, vision: true, tools: true },
  { id: "gpt-4o",  endpoint: "chat", tokenParam: "max_tokens", reasoning: null, vision: true, tools: true },

  // Gemini via Copilot
  { id: "gemini-3.1-pro-preview", endpoint: "chat", tokenParam: "max_tokens", reasoning: null, vision: true, tools: true },
  { id: "gemini-3-flash-preview", endpoint: "chat", tokenParam: "max_tokens", reasoning: null, vision: true, tools: true },
  { id: "gemini-2.5-pro",         endpoint: "chat", tokenParam: "max_tokens", reasoning: null, vision: true, tools: true },
]

const BY_ID = new Map(MODELS.map((m) => [m.id, m]))

// Aliases: Claude Code hardcodes anthropic model names. Point them at gpt-5.5
// since this Copilot account doesn't carry any Claude models.
const ALIASES: Record<string, string> = {
  "claude-3-5-sonnet-latest": "gpt-5.5",
  "claude-3-5-sonnet-20241022": "gpt-5.5",
  "claude-3-7-sonnet-latest": "gpt-5.5",
  "claude-sonnet-4": "gpt-5.5",
  "claude-sonnet-4.6": "gpt-5.5",
  "claude-opus-4": "gpt-5.5",
  "claude-opus-4.7": "gpt-5.5",
  "claude-haiku-4": "gpt-5.4-mini",
  "claude-haiku-4.5": "gpt-5.4-mini",
  "gpt-4-turbo": "gpt-4.1",
  "gpt-5": "gpt-5.5",
  "gpt-5-turbo": "gpt-5.5",
}

export function resolveModel(name: string): ModelSpec {
  // Runtime override: when the CLI forces a target model, route Anthropic-style
  // names (claude-*) through it instead of the static ALIASES table. Distinguish
  // the "small/fast" alias family (haiku) so it can pin to a cheaper model.
  if (defaultOverride && /^claude-/i.test(name)) {
    const target = /haiku/i.test(name)
      ? smallOverride ?? defaultOverride
      : defaultOverride
    const spec = BY_ID.get(target)
    if (spec) return spec
  }
  const resolved = ALIASES[name] ?? name
  const spec = BY_ID.get(resolved)
  if (spec) return spec
  // Generic fallback for unrecognised claude-* names (Anthropic ships new IDs
  // faster than we update the table). Haiku → small/fast model, everything
  // else → flagship.
  if (/^claude-/i.test(name)) {
    const fallback = /haiku/i.test(name) ? "gpt-5.4-mini" : "gpt-5.5"
    const spec2 = BY_ID.get(fallback)
    if (spec2) return spec2
  }
  throw new Error(`unknown model: ${name}. Known: ${[...BY_ID.keys()].join(", ")}`)
}

export function listModels(): ModelSpec[] {
  return MODELS
}

let defaultOverride: string | null = null
let smallOverride: string | null = null

export function setModelOverrides(opts: { default?: string | null; small?: string | null }): void {
  if (opts.default !== undefined) defaultOverride = opts.default
  if (opts.small !== undefined) smallOverride = opts.small
}

export function getModelOverrides(): { default: string | null; small: string | null } {
  return { default: defaultOverride, small: smallOverride }
}
