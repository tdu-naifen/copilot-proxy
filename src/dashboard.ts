// Terminal dashboard: sparklines for req/s & bytes/s, bar chart per model.
// No external deps — pure ANSI. Uses the alt-screen buffer so the user's normal
// scrollback is preserved when the proxy exits.

import { metrics } from "./metrics"
import { getModelOverrides } from "./models"

const SPARK = " ▁▂▃▄▅▆▇█"
const BAR_FULL = "█"
const BAR_EMPTY = "·"

const ESC = "\x1b["
const ALT_ON = "\x1b[?1049h"
const ALT_OFF = "\x1b[?1049l"
const HIDE_CURSOR = "\x1b[?25l"
const SHOW_CURSOR = "\x1b[?25h"
const CLEAR = "\x1b[2J"
const HOME = "\x1b[H"
const RESET = "\x1b[0m"
const DIM = "\x1b[2m"
const BOLD = "\x1b[1m"
const CYAN = "\x1b[36m"
const GREEN = "\x1b[32m"
const YELLOW = "\x1b[33m"
const RED = "\x1b[31m"

function sparkline(values: number[], width: number): string {
  const v = values.slice(-width)
  while (v.length < width) v.unshift(0)
  const max = Math.max(1, ...v)
  return v.map((x) => SPARK[Math.min(SPARK.length - 1, Math.round((x / max) * (SPARK.length - 1)))]).join("")
}

function bar(value: number, max: number, width: number): string {
  const filled = max <= 0 ? 0 : Math.round((value / max) * width)
  return CYAN + BAR_FULL.repeat(filled) + DIM + BAR_EMPTY.repeat(width - filled) + RESET
}

function fmtBytes(n: number): string {
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(2)} MB`
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`
}

function fmtCount(n: number): string {
  if (n < 1000) return String(n)
  if (n < 1_000_000) return `${(n / 1000).toFixed(1)}k`
  return `${(n / 1_000_000).toFixed(1)}m`
}

function fmtUptime(ms: number): string {
  const s = Math.floor(ms / 1000)
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const sec = s % 60
  if (h > 0) return `${h}h${m}m${sec}s`
  if (m > 0) return `${m}m${sec}s`
  return `${sec}s`
}

function pad(s: string, n: number): string {
  // visible-length padding ignoring ANSI escape sequences
  // eslint-disable-next-line no-control-regex
  const visible = s.replace(/\x1b\[[0-9;]*m/g, "")
  if (visible.length >= n) return s
  return s + " ".repeat(n - visible.length)
}

function activeDot(active: number): string {
  return active > 0 ? `${GREEN}●${RESET}` : `${DIM}○${RESET}`
}

function activeSpacer(active: number): string {
  return active > 0 ? `${GREEN}●${RESET}` : " "
}

function errorSuffix(errors: number): string {
  return errors > 0 ? ` ${RED}✗${errors}${RESET}` : ""
}

function compareActiveCount(a: { active: number; count: number }, b: { active: number; count: number }): number {
  return b.active - a.active || b.count - a.count
}

export interface DashboardOptions {
  url: string
  pickedModel: string | null
  smallModel: string | null
}

export function startDashboard(opts: DashboardOptions): { stop: () => void } {
  const out = process.stdout
  out.write(ALT_ON + HIDE_CURSOR + CLEAR + HOME)
  metrics.start()

  let stopped = false

  const render = (): void => {
    if (stopped) return
    const cols = Math.max(60, out.columns ?? 100)
    const rows = Math.max(20, out.rows ?? 30)
    const lines: string[] = []

    // ---- header ----
    const title = `${BOLD}${CYAN}copilot-proxy${RESET}`
    const sub = `${DIM}${opts.url}  ·  up ${fmtUptime(Date.now() - metrics.startedAt)}${RESET}`
    lines.push(`${title}  ${sub}`)
    const modelLine = opts.pickedModel
      ? `${DIM}claude-* → ${RESET}${GREEN}${opts.pickedModel}${RESET}${
          opts.smallModel ? `${DIM}, haiku → ${RESET}${GREEN}${opts.smallModel}${RESET}` : ""
        }`
      : `${DIM}routing via static alias table${RESET}`
    lines.push(modelLine)
    lines.push("")

    // ---- counters ----
    const errColor = metrics.totalErr > 0 ? RED : DIM
    lines.push(
      `${pad(`${BOLD}Total${RESET}  ${metrics.totalReq} reqs`, 24)}` +
        `${pad(`${BOLD}Active${RESET}  ${metrics.active}`, 20)}` +
        `${pad(`${BOLD}Errors${RESET}  ${errColor}${metrics.totalErr}${RESET}`, 20)}` +
        `${BOLD}Bytes${RESET}  ${fmtBytes(metrics.totalBytes)}`,
    )
    lines.push("")

    // ---- charts ----
    const chartW = Math.min(60, cols - 28)
    const reqs = metrics.reqsPerSec.ordered()
    const bytes = metrics.bytesPerSec.ordered()
    const tokens = metrics.tokensPerSec.ordered()
    const errors = metrics.errorsPerSec.ordered()
    const reqsNow = reqs[reqs.length - 1] ?? 0
    const bytesNow = bytes[bytes.length - 1] ?? 0
    const tokensNow = tokens[tokens.length - 1] ?? 0
    const errorsNow = errors[errors.length - 1] ?? 0
    const reqsMax = Math.max(1, ...reqs)
    const bytesMax = Math.max(1, ...bytes)
    const tokensMax = Math.max(1, ...tokens)
    const errorsMax = Math.max(1, ...errors)

    lines.push(`${BOLD}req/s${RESET}    ${YELLOW}${sparkline(reqs, chartW)}${RESET}  ${DIM}now${RESET} ${reqsNow}  ${DIM}peak${RESET} ${reqsMax}`)
    lines.push(`${BOLD}tok/s${RESET}    ${CYAN}${sparkline(tokens, chartW)}${RESET}  ${DIM}now${RESET} ${fmtCount(tokensNow)}  ${DIM}peak${RESET} ${fmtCount(tokensMax)} ${DIM}estimated${RESET}`)
    lines.push(`${BOLD}err/s${RESET}    ${RED}${sparkline(errors, chartW)}${RESET}  ${DIM}now${RESET} ${errorsNow}  ${DIM}peak${RESET} ${errorsMax}`)
    lines.push(`${BOLD}bytes/s${RESET}  ${GREEN}${sparkline(bytes, chartW)}${RESET}  ${DIM}now${RESET} ${fmtBytes(bytesNow)}  ${DIM}peak${RESET} ${fmtBytes(bytesMax)}`)
    lines.push("")

    // ---- per-model bar chart ----
    const entries = [...metrics.perModel.entries()]
      .sort((a, b) => b[1].count - a[1].count)
      .slice(0, Math.max(3, rows - lines.length - 4))
    if (entries.length === 0) {
      lines.push(`${DIM}(no traffic yet — waiting for requests)${RESET}`)
    } else {
      lines.push(`${BOLD}Models${RESET}  ${DIM}(by request count)${RESET}`)
      const maxCount = Math.max(...entries.map(([, v]) => v.count))
      const barW = Math.min(30, cols - 60)
      for (const [id, stats] of entries) {
        const activeMark = stats.active > 0 ? `${GREEN}●${RESET} ` : "  "
        const errPart = stats.errors > 0 ? ` ${RED}✗${stats.errors}${RESET}` : ""
        lines.push(
          `${activeMark}${pad(id, 24)} ${bar(stats.count, maxCount, barW)} ` +
            `${pad(String(stats.count), 5)} ${DIM}${pad(fmtBytes(stats.bytes), 10)}${RESET}${errPart}`,
        )
      }
    }

    const sessions = [...metrics.sessions.values()]
      .sort(compareActiveCount)
      .slice(0, Math.max(3, rows - lines.length - 5))
    if (sessions.length > 0) {
      lines.push("")
      lines.push(`${BOLD}Sessions${RESET}  ${DIM}(in-memory, current proxy process)${RESET}`)
      for (const session of sessions) {
        lines.push(
          `${activeDot(session.active)} ${pad(session.id, 18)} ` +
            `${DIM}active${RESET} ${pad(String(session.active), 3)} ` +
            `${DIM}req${RESET} ${pad(String(session.count), 4)} ` +
            `${DIM}tok${RESET} ${pad(fmtCount(session.estimatedTokens), 7)} ` +
            `${DIM}bytes${RESET} ${pad(fmtBytes(session.bytes), 9)}${errorSuffix(session.errors)}`,
        )
        const agents = [...session.agents.values()].sort(compareActiveCount)
        for (const [idx, agent] of agents.entries()) {
          const branch = idx === agents.length - 1 ? "└─" : "├─"
          lines.push(
            `  ${branch} ${activeSpacer(agent.active)} ${pad(`${agent.id} (${agent.kind})`, 24)} ` +
              `${DIM}active${RESET} ${pad(String(agent.active), 3)} ` +
              `${DIM}req${RESET} ${pad(String(agent.count), 4)} ` +
              `${DIM}tok${RESET} ${pad(fmtCount(agent.estimatedTokens), 7)}${errorSuffix(agent.errors)}`,
          )
          if (lines.length >= rows - 2) break
        }
        if (lines.length >= rows - 2) break
      }
    }

    // ---- footer ----
    while (lines.length < rows - 1) lines.push("")
    lines.push(`${DIM}q or Ctrl-C to quit${RESET}`)

    // single write: clear screen + home, then content
    out.write(CLEAR + HOME + lines.join("\n"))
  }

  const interval = setInterval(render, 500)
  interval.unref?.()

  const onResize = (): void => render()
  out.on("resize", onResize)

  // raw stdin so 'q' quits without needing Enter
  let keyHandler: ((chunk: Buffer) => void) | undefined
  if (process.stdin.isTTY) {
    process.stdin.setRawMode(true)
    process.stdin.resume()
    keyHandler = (chunk: Buffer): void => {
      const s = chunk.toString()
      if (s === "q" || s === "\x03") {
        stop()
        process.exit(0)
      }
    }
    process.stdin.on("data", keyHandler)
  }

  const stop = (): void => {
    if (stopped) return
    stopped = true
    clearInterval(interval)
    out.removeListener("resize", onResize)
    if (keyHandler) process.stdin.removeListener("data", keyHandler)
    try { process.stdin.setRawMode(false) } catch { /* ignore */ }
    process.stdin.pause()
    out.write(SHOW_CURSOR + ALT_OFF)
  }

  process.on("exit", stop)
  process.on("SIGINT", () => { stop(); process.exit(130) })
  process.on("SIGTERM", () => { stop(); process.exit(143) })

  render()
  // silence the unused-suffix lint complaint and re-export config if needed
  void getModelOverrides
  void ESC
  return { stop }
}
