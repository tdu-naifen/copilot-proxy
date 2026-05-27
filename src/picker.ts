// Interactive model picker. Uses raw-mode stdin + ANSI for arrow-key navigation.
// Falls back to the first option if stdin isn't a TTY (e.g. piped / CI).

import * as readline from "node:readline"
import type { ModelSpec } from "./models"

export interface PickerOptions {
  title?: string
  defaultIndex?: number
  // When true, allow skipping ("Use client-supplied model name") which returns null.
  allowSkip?: boolean
  skipLabel?: string
}

export async function pickModel(
  models: ModelSpec[],
  opts: PickerOptions = {},
): Promise<ModelSpec | null> {
  if (!process.stdin.isTTY) {
    return opts.allowSkip ? null : models[opts.defaultIndex ?? 0] ?? null
  }
  const items: Array<ModelSpec | null> = opts.allowSkip ? [null, ...models] : [...models]
  let sel = opts.defaultIndex ?? (opts.allowSkip ? 1 : 0)
  if (sel < 0 || sel >= items.length) sel = 0

  const out = process.stdout
  const title = opts.title ?? "Select model"
  const skipLabel = opts.skipLabel ?? "(passthrough — use client-supplied model name)"

  return new Promise<ModelSpec | null>((resolve) => {
    readline.emitKeypressEvents(process.stdin)
    process.stdin.setRawMode(true)
    process.stdin.resume()
    out.write("\x1b[?25l") // hide cursor

    let firstRender = true
    let lastRows = 0

    const clip = (s: string): string => {
      const cols = (out.columns ?? 80) - 1
      return s.length > cols ? s.slice(0, Math.max(0, cols - 1)) + "…" : s
    }

    const render = (): void => {
      if (!firstRender) {
        // Jump back to the top of the previous frame and erase everything below.
        out.write(`\x1b[${lastRows}A\r\x1b[J`)
      }
      firstRender = false
      const hint = "↑/↓ move · enter select · q abort"
      out.write(`\x1b[1m${clip(title)}\x1b[0m\n\x1b[2m${clip(hint)}\x1b[0m\n\n`)
      items.forEach((it, i) => {
        const marker = i === sel ? "\x1b[36m❯\x1b[0m " : "  "
        if (it === null) {
          const line = clip(`${marker}${skipLabel}`)
          out.write(`${i === sel ? "\x1b[1m" : ""}${line}\x1b[0m\n`)
        } else {
          const tag = it.endpoint === "responses" ? "responses" : "chat     "
          const vision = it.vision ? "vision" : "      "
          const line = clip(`${marker}${it.id.padEnd(28)} ${tag}  ${vision}`)
          out.write(`${i === sel ? "\x1b[1m" : ""}${line}\x1b[0m\n`)
        }
      })
      lastRows = items.length + 3
    }

    const cleanup = (): void => {
      out.write("\x1b[?25h") // show cursor
      try { process.stdin.setRawMode(false) } catch { /* ignore */ }
      process.stdin.removeListener("keypress", onKey)
      process.stdin.pause()
    }

    const onKey = (_str: string, key: readline.Key | undefined): void => {
      if (!key) return
      if (key.ctrl && key.name === "c") {
        cleanup()
        process.exit(130)
      }
      if (key.name === "q" || key.name === "escape") {
        cleanup()
        process.exit(0)
      }
      if (key.name === "up" || key.name === "k") {
        sel = (sel - 1 + items.length) % items.length
        render()
      } else if (key.name === "down" || key.name === "j") {
        sel = (sel + 1) % items.length
        render()
      } else if (key.name === "return") {
        cleanup()
        resolve(items[sel] ?? null)
      }
    }

    process.stdin.on("keypress", onKey)
    render()
  })
}
