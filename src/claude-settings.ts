// Patch ~/.claude/settings.json so Claude Code routes to this proxy.
// On start: snapshot existing `env`, write our values. On exit: restore.
//
// Atomic write via tmp + rename. No-ops gracefully if the file is missing
// or unparseable.

import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

import { log } from "./log"

const SETTINGS_PATH = join(homedir(), ".claude", "settings.json")

interface PatchOptions {
  url: string // e.g. http://127.0.0.1:4143
  model: string // primary model id (used for ANTHROPIC_MODEL + sonnet)
  smallModel: string // small/haiku model id
}

const MANAGED_KEYS = [
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_MODEL",
  "ANTHROPIC_DEFAULT_SONNET_MODEL",
  "ANTHROPIC_DEFAULT_OPUS_MODEL",
  "ANTHROPIC_DEFAULT_HAIKU_MODEL",
  "ANTHROPIC_SMALL_FAST_MODEL",
] as const

function readSettings(): Record<string, unknown> | null {
  if (!existsSync(SETTINGS_PATH)) return {}
  try {
    return JSON.parse(readFileSync(SETTINGS_PATH, "utf8"))
  } catch (e) {
    log.warn("could not parse claude settings.json", {
      path: SETTINGS_PATH,
      error: (e as Error).message,
    })
    return null
  }
}

function writeSettings(obj: Record<string, unknown>): void {
  const tmp = `${SETTINGS_PATH}.copilot-proxy.tmp`
  writeFileSync(tmp, JSON.stringify(obj, null, 2) + "\n", "utf8")
  renameSync(tmp, SETTINGS_PATH)
}

/**
 * Inject env into ~/.claude/settings.json so `claude` (and `claude -p`) route
 * Anthropic traffic to this proxy. Returns a `restore()` that puts the file
 * back the way we found it.
 */
export function patchClaudeSettings(opts: PatchOptions): () => void {
  const settings = readSettings()
  if (!settings) return () => {}

  const prevEnvRaw = settings.env
  const prevEnv =
    prevEnvRaw && typeof prevEnvRaw === "object"
      ? ({ ...(prevEnvRaw as Record<string, string>) })
      : null

  // Preserve any user-defined env entries we don't manage.
  const nextEnv: Record<string, string> = { ...(prevEnv ?? {}) }
  for (const k of MANAGED_KEYS) delete nextEnv[k]

  nextEnv.ANTHROPIC_BASE_URL = opts.url
  nextEnv.ANTHROPIC_AUTH_TOKEN = "copilot-proxy"
  nextEnv.ANTHROPIC_MODEL = opts.model
  nextEnv.ANTHROPIC_DEFAULT_SONNET_MODEL = opts.model
  nextEnv.ANTHROPIC_DEFAULT_OPUS_MODEL = opts.model
  nextEnv.ANTHROPIC_DEFAULT_HAIKU_MODEL = opts.smallModel
  nextEnv.ANTHROPIC_SMALL_FAST_MODEL = opts.smallModel

  const patched: Record<string, unknown> = { ...settings, env: nextEnv }

  try {
    writeSettings(patched)
    log.info("patched claude settings", {
      path: SETTINGS_PATH,
      url: opts.url,
      model: opts.model,
      smallModel: opts.smallModel,
    })
  } catch (e) {
    log.warn("could not write claude settings.json", {
      path: SETTINGS_PATH,
      error: (e as Error).message,
    })
    return () => {}
  }

  let restored = false
  return function restore(): void {
    if (restored) return
    restored = true
    const current = readSettings()
    if (!current) return
    if (prevEnv === null) {
      delete current.env
    } else {
      current.env = prevEnv
    }
    try {
      writeSettings(current)
    } catch (e) {
      log.warn("could not restore claude settings.json", {
        path: SETTINGS_PATH,
        error: (e as Error).message,
      })
    }
  }
}
