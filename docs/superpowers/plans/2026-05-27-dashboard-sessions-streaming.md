# Dashboard Sessions and Streaming Metrics Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add two-step model picking, in-memory session/subagent metrics, and more dynamic streaming charts for request, token, byte, and error activity.

**Architecture:** Keep metrics entirely in process memory inside `src/metrics.ts`; the dashboard imports this state directly and renders it without JSON endpoints, files, or IPC. Request handling in `src/server.ts` creates a per-request metrics context from headers plus existing request-shape signals, and stream translation reports estimated token deltas as text/tool deltas are emitted.

**Tech Stack:** Bun, TypeScript, Hono, Web Streams, ANSI terminal rendering.

---

## File Structure

- Modify `src/metrics.ts`: extend metrics with rolling `tokensPerSec` and `errorsPerSec`, request contexts, sessions, agents, and token estimation helpers.
- Modify `src/stream.ts`: accept an optional token callback and call it when translated text/tool deltas are emitted.
- Modify `src/server.ts`: build metrics context from request headers, session headers, agent headers, and `hasAssistantOrTool`; pass context to metrics and streams.
- Modify `src/dashboard.ts`: render token/error charts and session/agent hierarchy from in-memory metrics.
- Modify `src/index.ts`: run a second picker for haiku/small model when interactive picking is enabled.
- Modify `src/picker.ts`: no structural change expected; reuse existing picker for small model selection.
- Verify with `bun run typecheck` and a manual dashboard smoke run.

---

### Task 1: Extend in-memory metrics model

**Files:**
- Modify: `src/metrics.ts`

- [ ] **Step 1: Add context and stats types**

Add these interfaces near existing `PerModelStats`:

```ts
export interface MetricsContext {
  model: string
  sessionId: string
  agentId: string
  agentKind: "main" | "subagent" | "unknown"
}

export interface AgentStats {
  id: string
  kind: MetricsContext["agentKind"]
  count: number
  bytes: number
  estimatedTokens: number
  errors: number
  active: number
}

export interface SessionStats {
  id: string
  count: number
  bytes: number
  estimatedTokens: number
  errors: number
  active: number
  agents: Map<string, AgentStats>
}
```

- [ ] **Step 2: Add rolling rings and session storage**

Extend `Metrics` fields:

```ts
sessions = new Map<string, SessionStats>()
tokensPerSec = new Ring(WINDOW_SECONDS)
errorsPerSec = new Ring(WINDOW_SECONDS)

private currTokens = 0
private currErrors = 0
```

Update the ticker in `start()`:

```ts
this.reqsPerSec.push(this.currReq)
this.bytesPerSec.push(this.currBytes)
this.tokensPerSec.push(this.currTokens)
this.errorsPerSec.push(this.currErrors)
this.currReq = 0
this.currBytes = 0
this.currTokens = 0
this.currErrors = 0
```

- [ ] **Step 3: Add session and agent bucket helpers**

Add private helpers to `Metrics`:

```ts
private sessionBucket(id: string): SessionStats {
  let s = this.sessions.get(id)
  if (!s) {
    s = { id, count: 0, bytes: 0, estimatedTokens: 0, errors: 0, active: 0, agents: new Map() }
    this.sessions.set(id, s)
  }
  return s
}

private agentBucket(session: SessionStats, ctx: MetricsContext): AgentStats {
  let a = session.agents.get(ctx.agentId)
  if (!a) {
    a = { id: ctx.agentId, kind: ctx.agentKind, count: 0, bytes: 0, estimatedTokens: 0, errors: 0, active: 0 }
    session.agents.set(ctx.agentId, a)
  }
  return a
}
```

- [ ] **Step 4: Make request and byte methods context-aware**

Replace `requestStart(model: string)`, `requestEnd(model: string, ok: boolean)`, and `addBytes(model: string, n: number)` with overload-friendly context versions:

```ts
requestStart(ctx: MetricsContext): void {
  this.totalReq++
  this.currReq++
  this.active++
  const m = this.bucket(ctx.model)
  m.count++
  m.active++
  const s = this.sessionBucket(ctx.sessionId)
  const a = this.agentBucket(s, ctx)
  s.count++
  s.active++
  a.count++
  a.active++
}

requestEnd(ctx: MetricsContext, ok: boolean): void {
  this.active = Math.max(0, this.active - 1)
  const m = this.bucket(ctx.model)
  m.active = Math.max(0, m.active - 1)
  const s = this.sessionBucket(ctx.sessionId)
  const a = this.agentBucket(s, ctx)
  s.active = Math.max(0, s.active - 1)
  a.active = Math.max(0, a.active - 1)
  if (!ok) {
    this.totalErr++
    this.currErrors++
    m.errors++
    s.errors++
    a.errors++
  }
}

addBytes(ctx: MetricsContext, n: number): void {
  if (n <= 0) return
  this.totalBytes += n
  this.currBytes += n
  this.bucket(ctx.model).bytes += n
  const s = this.sessionBucket(ctx.sessionId)
  const a = this.agentBucket(s, ctx)
  s.bytes += n
  a.bytes += n
}

addEstimatedTokens(ctx: MetricsContext, n: number): void {
  if (n <= 0) return
  this.currTokens += n
  const s = this.sessionBucket(ctx.sessionId)
  const a = this.agentBucket(s, ctx)
  s.estimatedTokens += n
  a.estimatedTokens += n
}
```

- [ ] **Step 5: Update `meterStream` to accept context**

Change signature and internals:

```ts
export function meterStream(
  src: ReadableStream<Uint8Array> | null,
  ctx: MetricsContext,
): ReadableStream<Uint8Array> {
  if (!src) {
    metrics.requestEnd(ctx, true)
    return new ReadableStream({ start(c) { c.close() } })
  }
  return new ReadableStream<Uint8Array>({
    async start(controller) {
      const reader = src.getReader()
      let ok = true
      try {
        while (true) {
          const { value, done } = await reader.read()
          if (done) break
          if (value) {
            metrics.addBytes(ctx, value.byteLength)
            controller.enqueue(value)
          }
        }
        controller.close()
      } catch (e) {
        ok = false
        controller.error(e)
      } finally {
        metrics.requestEnd(ctx, ok)
        try { reader.releaseLock() } catch { /* ignore */ }
      }
    },
    cancel(reason) {
      metrics.requestEnd(ctx, true)
      return src.cancel(reason)
    },
  })
}
```

- [ ] **Step 6: Add token estimation helper**

Add exported helper at bottom:

```ts
export function estimateTokens(text: string): number {
  if (!text) return 0
  let weighted = 0
  for (const ch of text) weighted += ch.charCodeAt(0) > 127 ? 1 : 0.25
  return Math.max(1, Math.ceil(weighted))
}
```

- [ ] **Step 7: Run typecheck to expose call-site errors**

Run: `bun run typecheck`

Expected: FAIL with TypeScript errors in `src/server.ts` where old `string` model arguments are still passed.

---

### Task 2: Report estimated streaming tokens from translators

**Files:**
- Modify: `src/stream.ts`

- [ ] **Step 1: Add callback type**

Add near existing interfaces:

```ts
export type TokenObserver = (text: string) => void
```

- [ ] **Step 2: Update translator signatures**

Change signatures:

```ts
export function translateChatStream(
  upstream: ReadableStream<Uint8Array> | null,
  requestedModel: string,
  onTokenText?: TokenObserver,
): ReadableStream<Uint8Array> {
```

```ts
export function translateResponsesStream(
  upstream: ReadableStream<Uint8Array> | null,
  requestedModel: string,
  onTokenText?: TokenObserver,
): ReadableStream<Uint8Array> {
```

- [ ] **Step 3: Call observer for chat text and tool deltas**

In chat stream text branch, before `writeAnthropicEvent`:

```ts
onTokenText?.(d.content)
```

In chat tool argument branch, before `writeAnthropicEvent`:

```ts
onTokenText?.(args)
```

- [ ] **Step 4: Call observer for responses text and tool deltas**

In responses `response.output_text.delta` branch, before `writeAnthropicEvent`:

```ts
onTokenText?.(e.delta)
```

In responses `response.function_call_arguments.delta` branch, before `writeAnthropicEvent`:

```ts
onTokenText?.(e.delta)
```

- [ ] **Step 5: Run typecheck**

Run: `bun run typecheck`

Expected: still fails until `src/server.ts` is updated for new metrics context.

---

### Task 3: Create request metrics contexts in server

**Files:**
- Modify: `src/server.ts`

- [ ] **Step 1: Update imports**

Change metrics import to:

```ts
import { estimateTokens, meterStream, metrics, type MetricsContext } from "./metrics"
```

- [ ] **Step 2: Add context helper**

Add before `jsonSize`:

```ts
function metricsContext(
  c: { req: { header: (name: string) => string | undefined } },
  model: string,
  hasAssistantOrTool = false,
): MetricsContext {
  const sessionId =
    c.req.header("x-claude-session-id") ??
    c.req.header("x-session-id") ??
    "default"
  const inferredKind = hasAssistantOrTool ? "subagent" : "main"
  const agentKindHeader = c.req.header("x-claude-agent-kind") ?? c.req.header("x-agent-kind")
  const agentKind =
    agentKindHeader === "main" || agentKindHeader === "subagent" || agentKindHeader === "unknown"
      ? agentKindHeader
      : inferredKind
  const agentId =
    c.req.header("x-claude-agent-id") ??
    c.req.header("x-agent-id") ??
    (agentKind === "main" ? "main" : "agent")
  return { model, sessionId, agentId, agentKind }
}

function tokenObserver(ctx: MetricsContext): (text: string) => void {
  return (text: string) => metrics.addEstimatedTokens(ctx, estimateTokens(text))
}
```

- [ ] **Step 3: Update Anthropic request flow**

Move `metrics.requestStart` until after `hasAssistantOrTool` is known. In the responses branch after `anthropicToResponses`:

```ts
const ctx = metricsContext(c, spec.id, hasAssistantOrTool)
metrics.requestStart(ctx)
```

Pass context into stream and non-stream calls:

```ts
const translated = translateResponsesStream(upstream.body as ReadableStream<Uint8Array> | null, req.model, tokenObserver(ctx))
return new Response(meterStream(translated, ctx), { headers: sseHeaders() })
```

For non-stream:

```ts
metrics.addBytes(ctx, jsonSize(out))
metrics.requestEnd(ctx, true)
```

In catch blocks, use a context created before the try if needed:

```ts
let ctx: MetricsContext | null = null
```

Then in catch:

```ts
if (ctx) metrics.requestEnd(ctx, false)
```

- [ ] **Step 4: Update chat branch similarly**

After `anthropicToChat`:

```ts
ctx = metricsContext(c, spec.id, hasAssistantOrTool)
metrics.requestStart(ctx)
```

Streaming:

```ts
const translated = translateChatStream(upstream.body as ReadableStream<Uint8Array> | null, req.model, tokenObserver(ctx))
return new Response(meterStream(translated, ctx), { headers: sseHeaders() })
```

Non-stream:

```ts
metrics.addBytes(ctx, jsonSize(out))
metrics.requestEnd(ctx, true)
```

- [ ] **Step 5: Update OpenAI passthrough flow**

Before `metrics.requestStart`:

```ts
const ctx = metricsContext(c, spec.id, false)
metrics.requestStart(ctx)
```

Replace model-string calls:

```ts
metrics.requestEnd(ctx, false)
return new Response(meterStream(upstream.body as ReadableStream<Uint8Array> | null, ctx), { headers: sseHeaders() })
metrics.addBytes(ctx, jsonSize(data))
metrics.requestEnd(ctx, true)
```

In catch:

```ts
metrics.requestEnd(ctx, false)
```

- [ ] **Step 6: Run typecheck**

Run: `bun run typecheck`

Expected: PASS.

---

### Task 4: Render streaming, error, and session charts in dashboard

**Files:**
- Modify: `src/dashboard.ts`

- [ ] **Step 1: Add helper for compact numbers**

Add near `fmtBytes`:

```ts
function fmtCount(n: number): string {
  if (n < 1000) return String(n)
  if (n < 1_000_000) return `${(n / 1000).toFixed(1)}k`
  return `${(n / 1_000_000).toFixed(1)}m`
}
```

- [ ] **Step 2: Render token and error charts**

In charts section, add:

```ts
const tokens = metrics.tokensPerSec.ordered()
const errors = metrics.errorsPerSec.ordered()
const tokensNow = tokens[tokens.length - 1] ?? 0
const errorsNow = errors[errors.length - 1] ?? 0
const tokensMax = Math.max(1, ...tokens)
const errorsMax = Math.max(1, ...errors)
```

Render after `req/s`:

```ts
lines.push(`${BOLD}tok/s${RESET}    ${CYAN}${sparkline(tokens, chartW)}${RESET}  ${DIM}now${RESET} ${fmtCount(tokensNow)}  ${DIM}peak${RESET} ${fmtCount(tokensMax)} ${DIM}estimated${RESET}`)
lines.push(`${BOLD}err/s${RESET}    ${RED}${sparkline(errors, chartW)}${RESET}  ${DIM}now${RESET} ${errorsNow}  ${DIM}peak${RESET} ${errorsMax}`)
```

- [ ] **Step 3: Render sessions below models**

After model chart block, add:

```ts
const sessions = [...metrics.sessions.values()]
  .sort((a, b) => b.active - a.active || b.count - a.count)
  .slice(0, Math.max(3, rows - lines.length - 5))
if (sessions.length > 0) {
  lines.push("")
  lines.push(`${BOLD}Sessions${RESET}  ${DIM}(in-memory, current proxy process)${RESET}`)
  for (const session of sessions) {
    const mark = session.active > 0 ? `${GREEN}●${RESET}` : `${DIM}○${RESET}`
    const errPart = session.errors > 0 ? ` ${RED}✗${session.errors}${RESET}` : ""
    lines.push(
      `${mark} ${pad(session.id, 18)} ` +
        `${DIM}active${RESET} ${pad(String(session.active), 3)} ` +
        `${DIM}req${RESET} ${pad(String(session.count), 4)} ` +
        `${DIM}tok${RESET} ${pad(fmtCount(session.estimatedTokens), 7)} ` +
        `${DIM}bytes${RESET} ${pad(fmtBytes(session.bytes), 9)}${errPart}`,
    )
    const agents = [...session.agents.values()].sort((a, b) => b.active - a.active || b.count - a.count)
    for (const [idx, agent] of agents.entries()) {
      const branch = idx === agents.length - 1 ? "└─" : "├─"
      const active = agent.active > 0 ? `${GREEN}●${RESET}` : " "
      const agentErr = agent.errors > 0 ? ` ${RED}✗${agent.errors}${RESET}` : ""
      lines.push(
        `  ${branch} ${active} ${pad(`${agent.id} (${agent.kind})`, 24)} ` +
          `${DIM}active${RESET} ${pad(String(agent.active), 3)} ` +
          `${DIM}req${RESET} ${pad(String(agent.count), 4)} ` +
          `${DIM}tok${RESET} ${pad(fmtCount(agent.estimatedTokens), 7)}${agentErr}`,
      )
      if (lines.length >= rows - 2) break
    }
    if (lines.length >= rows - 2) break
  }
}
```

- [ ] **Step 4: Run typecheck**

Run: `bun run typecheck`

Expected: PASS.

---

### Task 5: Add two-step picker for primary and small models

**Files:**
- Modify: `src/index.ts`

- [ ] **Step 1: Change picker flow**

Replace the existing `if (shouldPick)` block with:

```ts
if (shouldPick) {
  const picked = await pickModel(listModels(), {
    title: "Pick the upstream model for Claude Code sonnet/opus (claude-* will route here)",
    allowSkip: true,
    skipLabel: "(use static alias table — claude-* maps to gpt-5.5)",
    defaultIndex: 1,
  })
  if (picked) {
    args.model = picked.id
    const smallPicked = await pickModel(listModels(), {
      title: "Pick the upstream model for Claude Code haiku/small",
      allowSkip: true,
      skipLabel: `(follow primary model — ${picked.id})`,
      defaultIndex: Math.max(1, listModels().findIndex((m) => m.id === "gpt-5.4-mini") + 1),
    })
    if (smallPicked) args.smallModel = smallPicked.id
  }
}
```

- [ ] **Step 2: Preserve command-line behavior**

Keep existing override block unchanged:

```ts
if (args.model) {
  setModelOverrides({
    default: args.model,
    small: args.smallModel ?? args.model,
  })
}
```

- [ ] **Step 3: Ensure dashboard displays effective small model**

Change dashboard startup call to pass effective values:

```ts
startDashboard({ url, pickedModel: effectiveModel, smallModel: effectiveSmallModel })
```

Change non-dashboard log similarly:

```ts
log.info("listening", {
  url,
  model: effectiveModel,
  smallModel: effectiveSmallModel,
})
```

- [ ] **Step 4: Run typecheck**

Run: `bun run typecheck`

Expected: PASS.

---

### Task 6: Manual verification

**Files:**
- No source changes expected.

- [ ] **Step 1: Build**

Run: `bun run build`

Expected: command exits 0 and writes `dist/index.js`.

- [ ] **Step 2: Start dashboard manually**

Run: `bun run src/index.ts --model gpt-5.5 --small-model gpt-5.4-mini --dashboard`

Expected dashboard header shows `claude-* → gpt-5.5, haiku → gpt-5.4-mini`.

- [ ] **Step 3: Send a non-streaming request with session headers**

Run in another shell:

```bash
curl -s http://127.0.0.1:4143/v1/messages \
  -H 'content-type: application/json' \
  -H 'x-claude-session-id: smoke-session' \
  -H 'x-claude-agent-id: main' \
  -H 'x-claude-agent-kind: main' \
  -d '{"model":"claude-sonnet-4.6","max_tokens":8,"messages":[{"role":"user","content":"Say hi"}]}'
```

Expected dashboard shows `smoke-session` with `main (main)`.

- [ ] **Step 4: Send a streaming request with subagent headers**

Run in another shell:

```bash
curl -N http://127.0.0.1:4143/v1/messages \
  -H 'content-type: application/json' \
  -H 'x-claude-session-id: smoke-session' \
  -H 'x-claude-agent-id: worker-1' \
  -H 'x-claude-agent-kind: subagent' \
  -d '{"model":"claude-haiku-4.5","stream":true,"max_tokens":32,"messages":[{"role":"user","content":"Count from one to five"}]}'
```

Expected dashboard shows `worker-1 (subagent)`, active request while streaming, bytes increasing, and `tok/s` bars moving.

- [ ] **Step 5: Verify no metrics endpoint was added**

Run: `grep -R "metrics.json" -n src docs || true`

Expected: no source endpoint references beyond this plan file.

---

## Self-Review

- Spec coverage: two-step model picker is covered by Task 5; in-memory-only metrics by Task 1 and dashboard direct import; session/subagent hierarchy by Tasks 1, 3, 4; streaming token chart by Tasks 1, 2, 4; error chart by Tasks 1 and 4; no `/metrics.json` by architecture and Task 6.
- Placeholder scan: no TBD/TODO/fill-in steps remain.
- Type consistency: `MetricsContext`, `AgentStats`, `SessionStats`, `TokenObserver`, `estimateTokens`, `tokenObserver`, and `metricsContext` names are consistent across tasks.
