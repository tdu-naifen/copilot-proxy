#!/usr/bin/env node
// CLI entry. Run with: bun run src/index.ts [flags]
// Or via npx after install: npx copilot-proxy [flags]
//
// Flags:
//   --port N             listen port (default 4143)
//   --host H             listen host (default 127.0.0.1)
//   --model ID           pin all claude-* requests to this upstream model
//   --small-model ID     pin claude-haiku-* requests to this model (defaults to --model)
//   --pick               interactive model picker (auto-enabled if TTY and no --model)
//   --no-pick            disable the auto-picker; use static alias table
//   --dashboard          render a live terminal dashboard instead of log lines
//   --list-models        print available models and exit
//   -h, --help           show help

import { serve } from "@hono/node-server"
import { getCopilotToken } from "./auth"
import { patchClaudeSettings } from "./claude-settings"
import { startDashboard } from "./dashboard"
import { log, setLogQuiet } from "./log"
import { listModels, resolveModel, setModelOverrides } from "./models"
import { pickModel } from "./picker"
import { createApp } from "./server"

interface CliArgs {
  host: string
  port: number
  model: string | null
  smallModel: string | null
  pick: boolean | null
  dashboard: boolean
  listModels: boolean
  help: boolean
}

function parseArgs(argv: string[]): CliArgs {
  const args: CliArgs = {
    host: process.env.HOST ?? "127.0.0.1",
    port: Number(process.env.PORT ?? 4143),
    model: process.env.COPILOT_PROXY_MODEL ?? null,
    smallModel: process.env.COPILOT_PROXY_SMALL_MODEL ?? null,
    pick: null,
    dashboard: false,
    listModels: false,
    help: false,
  }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    const next = (): string => {
      const v = argv[i + 1]
      if (!v) throw new Error(`missing value for ${a}`)
      i++
      return v
    }
    switch (a) {
      case "--port": args.port = Number(next()); break
      case "--host": args.host = next(); break
      case "--model": args.model = next(); break
      case "--small-model": args.smallModel = next(); break
      case "--pick": args.pick = true; break
      case "--no-pick": args.pick = false; break
      case "--dashboard": args.dashboard = true; break
      case "--list-models": args.listModels = true; break
      case "-h":
      case "--help": args.help = true; break
      default:
        if (a?.startsWith("--")) throw new Error(`unknown flag: ${a}`)
    }
  }
  return args
}

function printHelp(): void {
  process.stdout.write(`copilot-proxy — Anthropic/OpenAI proxy over GitHub Copilot

Usage:
  copilot-proxy [options]

Options:
  --port N              Listen port (default 4143)
  --host H              Listen host (default 127.0.0.1)
  --model ID            Pin claude-* requests to this model
  --small-model ID      Pin claude-haiku-* to this model (default = --model)
  --pick                Interactive model picker (auto in TTY)
  --no-pick             Disable the auto-picker
  --dashboard           Live terminal dashboard
  --list-models         List models and exit
  -h, --help            Show this help

Examples:
  npx copilot-proxy --port 4143
  npx copilot-proxy --model gpt-5.5 --small-model gpt-5.4-mini --dashboard
  npx copilot-proxy --pick --dashboard
`)
}

let args: CliArgs
try {
  args = parseArgs(process.argv.slice(2))
} catch (e) {
  process.stderr.write(`error: ${(e as Error).message}\n`)
  printHelp()
  process.exit(2)
}

if (args.help) { printHelp(); process.exit(0) }

const models = listModels()

if (args.listModels) {
  for (const m of models) {
    process.stdout.write(
      `${m.id.padEnd(28)} ${m.endpoint.padEnd(10)} ${m.vision ? "vision" : "      "} ${m.tools ? "tools" : "     "}\n`,
    )
  }
  process.exit(0)
}

// Decide whether to launch the picker:
//   --model present     → never pick
//   --pick              → always pick
//   --no-pick           → never pick
//   neither + TTY       → auto-pick (so `npx .` gives the menu)
//   non-interactive     → skip (CI, systemd, docker)
const shouldPick =
  !args.model &&
  (args.pick === true || (args.pick === null && process.stdin.isTTY && process.stdout.isTTY))

if (shouldPick) {
  const picked = await pickModel(models, {
    title: "Pick the upstream model for Claude Code sonnet/opus (claude-* will route here)",
    allowSkip: true,
    skipLabel: "(use static alias table — claude-* maps to gpt-5.5)",
    defaultIndex: 1,
  })
  if (picked) {
    args.model = picked.id
    const defaultSmallModel = resolveModel("claude-haiku-4-5").id
    const smallPicked = await pickModel(models, {
      title: "Pick the upstream model for Claude Code haiku/small",
      allowSkip: true,
      skipLabel: `(follow primary model — ${picked.id})`,
      defaultIndex: Math.max(1, models.findIndex((m) => m.id === defaultSmallModel) + 1),
    })
    if (smallPicked) args.smallModel = smallPicked.id
  }
}

if (args.model) {
  setModelOverrides({
    default: args.model,
    small: args.smallModel ?? args.model,
  })
}

// Warm up auth so failures surface at startup instead of on first request.
try {
  await getCopilotToken()
} catch (e) {
  log.error("startup auth failed", { error: (e as Error).message })
  process.exit(1)
}

const app = createApp()

serve({
  hostname: args.host,
  port: args.port,
  fetch: app.fetch,
})

const url = `http://${args.host}:${args.port}`

// Inject ANTHROPIC_* into ~/.claude/settings.json so `claude` / `claude -p`
// route to this proxy. Snapshot is restored on shutdown.
const effectiveModel = args.model ?? resolveModel("claude-sonnet-4-5").id
const effectiveSmallModel = args.smallModel ?? args.model ?? resolveModel("claude-haiku-4-5").id
const restoreClaudeSettings = patchClaudeSettings({
  url,
  model: effectiveModel,
  smallModel: effectiveSmallModel,
})

let exiting = false
function shutdown(code: number): void {
  if (exiting) return
  exiting = true
  try { restoreClaudeSettings() } catch { /* ignore */ }
  process.exit(code)
}
process.on("SIGINT", () => shutdown(130))
process.on("SIGTERM", () => shutdown(143))
process.on("exit", () => { try { restoreClaudeSettings() } catch { /* ignore */ } })

if (args.dashboard) {
  setLogQuiet(true)
  startDashboard({ url, pickedModel: effectiveModel, smallModel: effectiveSmallModel })
} else {
  log.info("listening", {
    url,
    model: effectiveModel,
    smallModel: effectiveSmallModel,
  })
}

