// Lightweight in-process metrics for the dashboard.
//
// Tracks rolling per-second windows (last 60s), cumulative per-model counters,
// and per-session/agent counters. Single global instance; safe to import from anywhere.

const WINDOW_SECONDS = 60
const MAX_SESSIONS = 100
const MAX_AGENTS_PER_SESSION = 25

class Ring {
  values: number[]
  idx = 0
  constructor(public size: number) {
    this.values = new Array(size).fill(0)
  }
  push(v: number): void {
    this.values[this.idx] = v
    this.idx = (this.idx + 1) % this.size
  }
  // Returns oldest→newest.
  ordered(): number[] {
    return [...this.values.slice(this.idx), ...this.values.slice(0, this.idx)]
  }
}

export interface PerModelStats {
  count: number
  bytes: number
  errors: number
  active: number
}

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


class Metrics {
  startedAt = Date.now()
  totalReq = 0
  totalErr = 0
  totalBytes = 0
  active = 0
  perModel = new Map<string, PerModelStats>()
  sessions = new Map<string, SessionStats>()
  reqsPerSec = new Ring(WINDOW_SECONDS)
  bytesPerSec = new Ring(WINDOW_SECONDS)
  tokensPerSec = new Ring(WINDOW_SECONDS)
  errorsPerSec = new Ring(WINDOW_SECONDS)

  private currReq = 0
  private currBytes = 0
  private currTokens = 0
  private currErrors = 0
  private ticker?: ReturnType<typeof setInterval>

  start(): void {
    if (this.ticker) return
    this.ticker = setInterval(() => {
      this.reqsPerSec.push(this.currReq)
      this.bytesPerSec.push(this.currBytes)
      this.tokensPerSec.push(this.currTokens)
      this.errorsPerSec.push(this.currErrors)
      this.currReq = 0
      this.currBytes = 0
      this.currTokens = 0
      this.currErrors = 0
    }, 1000)
    this.ticker.unref?.()
  }

  stop(): void {
    if (this.ticker) clearInterval(this.ticker)
    this.ticker = undefined
  }

  private bucket(model: string): PerModelStats {
    let m = this.perModel.get(model)
    if (!m) {
      m = { count: 0, bytes: 0, errors: 0, active: 0 }
      this.perModel.set(model, m)
    }
    return m
  }

  private sessionBucket(id: string): SessionStats {
    let s = this.sessions.get(id)
    if (!s) {
      const sessionId = this.sessions.size >= MAX_SESSIONS ? "other" : id
      s = this.sessions.get(sessionId)
      if (!s) {
        s = { id: sessionId, count: 0, bytes: 0, estimatedTokens: 0, errors: 0, active: 0, agents: new Map() }
        this.sessions.set(sessionId, s)
      }
    }
    return s
  }

  private agentBucket(session: SessionStats, ctx: MetricsContext): AgentStats {
    const agentId = session.agents.size >= MAX_AGENTS_PER_SESSION && !session.agents.has(ctx.agentId)
      ? "other"
      : ctx.agentId
    let a = session.agents.get(agentId)
    if (!a) {
      a = { id: agentId, kind: agentId === "other" ? "unknown" : ctx.agentKind, count: 0, bytes: 0, estimatedTokens: 0, errors: 0, active: 0 }
      session.agents.set(agentId, a)
    }
    return a
  }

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

}

export const metrics = new Metrics()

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

export function estimateTokens(text: string): number {
  if (!text) return 0
  return Math.max(1, Math.ceil(text.length / 4))
}
