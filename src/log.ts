// Tiny structured logger. Writes to stderr so request output on stdout stays clean.
const levels = { debug: 10, info: 20, warn: 30, error: 40 } as const
type Level = keyof typeof levels

const envLevel = (process.env.LOG_LEVEL ?? "info").toLowerCase() as Level
let threshold: number = levels[envLevel] ?? levels.info

// When the dashboard is on, log lines would scramble the TUI. Callers flip this
// to suppress everything below `error`.
let quiet = false

export function setLogQuiet(on: boolean): void {
  quiet = on
}

export function setLogLevel(level: Level): void {
  threshold = levels[level] ?? levels.info
}

function emit(level: Level, msg: string, fields?: Record<string, unknown>) {
  if (levels[level] < threshold) return
  if (quiet && levels[level] < levels.error) return
  const line = {
    t: new Date().toISOString(),
    level,
    msg,
    ...fields,
  }
  process.stderr.write(JSON.stringify(line) + "\n")
}

export const log = {
  debug: (msg: string, fields?: Record<string, unknown>) => emit("debug", msg, fields),
  info: (msg: string, fields?: Record<string, unknown>) => emit("info", msg, fields),
  warn: (msg: string, fields?: Record<string, unknown>) => emit("warn", msg, fields),
  error: (msg: string, fields?: Record<string, unknown>) => emit("error", msg, fields),
}
