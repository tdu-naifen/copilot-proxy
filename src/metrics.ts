// Lightweight in-process metrics for the dashboard.
//
// Tracks rolling per-second windows (last 60s) for request rate and bytes/s,
// plus cumulative per-model counters. Single global instance; safe to import
// from anywhere.

const WINDOW_SECONDS = 60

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

class Metrics {
  startedAt = Date.now()
  totalReq = 0
  totalErr = 0
  totalBytes = 0
  active = 0
  perModel = new Map<string, PerModelStats>()
  reqsPerSec = new Ring(WINDOW_SECONDS)
  bytesPerSec = new Ring(WINDOW_SECONDS)

  private currReq = 0
  private currBytes = 0
  private ticker?: ReturnType<typeof setInterval>

  start(): void {
    if (this.ticker) return
    this.ticker = setInterval(() => {
      this.reqsPerSec.push(this.currReq)
      this.bytesPerSec.push(this.currBytes)
      this.currReq = 0
      this.currBytes = 0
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

  requestStart(model: string): void {
    this.totalReq++
    this.currReq++
    this.active++
    const m = this.bucket(model)
    m.count++
    m.active++
  }

  requestEnd(model: string, ok: boolean): void {
    this.active = Math.max(0, this.active - 1)
    const m = this.bucket(model)
    m.active = Math.max(0, m.active - 1)
    if (!ok) {
      this.totalErr++
      m.errors++
    }
  }

  addBytes(model: string, n: number): void {
    if (n <= 0) return
    this.totalBytes += n
    this.currBytes += n
    this.bucket(model).bytes += n
  }
}

export const metrics = new Metrics()

// Wrap a ReadableStream so each chunk's byte length is counted against the
// given model. Also calls requestEnd(model, ok) when the stream terminates.
export function meterStream(
  src: ReadableStream<Uint8Array> | null,
  model: string,
): ReadableStream<Uint8Array> {
  if (!src) {
    metrics.requestEnd(model, true)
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
            metrics.addBytes(model, value.byteLength)
            controller.enqueue(value)
          }
        }
        controller.close()
      } catch (e) {
        ok = false
        controller.error(e)
      } finally {
        metrics.requestEnd(model, ok)
        try { reader.releaseLock() } catch { /* ignore */ }
      }
    },
    cancel(reason) {
      metrics.requestEnd(model, true)
      return src.cancel(reason)
    },
  })
}
