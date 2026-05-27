// Auth: read GitHub OAuth token from cache (reuse betahi/ericc bridges' caches),
// exchange for short-lived Copilot bearer, auto-refresh before expiry.
//
// We deliberately do NOT implement device flow here — token acquisition is
// delegated to existing tools. If you don't have a cached token, run:
//   npx betahi-copilot-bridge@latest auth
// once and we'll pick it up.

import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { log } from "./log"

const TOKEN_CACHE_CANDIDATES = [
  path.join(os.homedir(), ".local/share/copilot-bridge/github_token"),
  path.join(os.homedir(), ".local/share/copilot-api/github_token"),
]

const COPILOT_TOKEN_URL = "https://api.github.com/copilot_internal/v2/token"

// Headers required for the Copilot token-exchange endpoint. These are the
// stable VS Code Chat values; they're not secret, just expected.
const EDITOR_VERSION = "vscode/1.121.0"
const EDITOR_PLUGIN_VERSION = "copilot-chat/0.26.7"
const USER_AGENT = "GitHubCopilotChat/0.26.7"

type CopilotToken = {
  token: string
  expiresAt: number // epoch ms
  apiHost: string  // base URL for chat/completions, /models, etc.
}

const DEFAULT_API_HOST = "https://api.githubcopilot.com"

// Live ESM binding: consumers `import { COPILOT_BASE_URL }` and pick up
// updates automatically. fetchCopilotToken() rewrites this on each refresh.
export let COPILOT_BASE_URL = DEFAULT_API_HOST

let cached: CopilotToken | null = null
let inflight: Promise<CopilotToken> | null = null

function readGithubToken(): string {
  for (const file of TOKEN_CACHE_CANDIDATES) {
    try {
      const raw = fs.readFileSync(file, "utf8").trim()
      if (raw) {
        log.debug("loaded github token", { file })
        return raw
      }
    } catch {
      // try next
    }
  }
  throw new Error(
    `No GitHub token found. Run "npx betahi-copilot-bridge@latest auth" once, ` +
      `or place a token at ${TOKEN_CACHE_CANDIDATES[0]}.`,
  )
}

async function fetchCopilotToken(): Promise<CopilotToken> {
  const ghToken = readGithubToken()
  const res = await fetch(COPILOT_TOKEN_URL, {
    method: "GET",
    headers: {
      authorization: `token ${ghToken}`,
      "editor-version": EDITOR_VERSION,
      "editor-plugin-version": EDITOR_PLUGIN_VERSION,
      "user-agent": USER_AGENT,
      accept: "application/json",
    },
  })
  if (!res.ok) {
    const body = await res.text().catch(() => "")
    throw new Error(`copilot token exchange failed: ${res.status} ${body.slice(0, 200)}`)
  }
  const data = (await res.json()) as {
    token: string
    expires_at: number
    endpoints?: { api?: string }
    sku?: string
  }
  const expiresAt = data.expires_at * 1000
  const apiHost = data.endpoints?.api ?? DEFAULT_API_HOST
  COPILOT_BASE_URL = apiHost
  log.info("refreshed copilot token", {
    expiresIn: Math.round((expiresAt - Date.now()) / 1000),
    apiHost,
    sku: data.sku,
  })
  return { token: data.token, expiresAt, apiHost }
}

// Returns a valid Copilot bearer token, refreshing within 60s of expiry.
export async function getCopilotToken(): Promise<string> {
  return (await getCopilotSession()).token
}

// Returns the per-account API base URL (varies between individual and
// enterprise tenants). Always go through this rather than the legacy constant.
export async function getCopilotApiHost(): Promise<string> {
  return (await getCopilotSession()).apiHost
}

async function getCopilotSession(): Promise<CopilotToken> {
  const now = Date.now()
  if (cached && cached.expiresAt - now > 60_000) {
    return cached
  }
  if (inflight) return inflight
  inflight = fetchCopilotToken()
  try {
    cached = await inflight
    return cached
  } finally {
    inflight = null
  }
}

// Stable headers Copilot expects on every upstream request.
export function copilotHeaders(token: string): Record<string, string> {
  return {
    authorization: `Bearer ${token}`,
    "content-type": "application/json",
    accept: "application/json",
    "copilot-integration-id": "vscode-chat",
    "editor-version": EDITOR_VERSION,
    "editor-plugin-version": EDITOR_PLUGIN_VERSION,
    "user-agent": USER_AGENT,
    "openai-intent": "conversation-panel",
    "x-github-api-version": "2025-04-01",
    "x-request-id": crypto.randomUUID(),
  }
}
