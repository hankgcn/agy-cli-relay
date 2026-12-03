// agy-cli-relay (local fork): a local proxy between agy and a relay.
//
// agy's own internal calls (the conversation title generator and the
// sir_flash_lite safety pre-check) ask for gemini-3.1-flash-lite-preview.
// The proxy reads the relay's model list once per relay and remembers the
// result (a fallback answer is read again after a minute):
//   1. gemini-3.1-flash-lite-preview is listed -> pass through untouched
//      (model and thinking level kept).
//   2. gemini-3.1-flash-lite (without -preview) is listed -> rewrite only
//      the path model name to gemini-3.1-flash-lite, keeping the original
//      thinking level (e.g. MINIMAL) untouched.
//   3. Neither is listed (or the list cannot be read) -> rewrite to
//      gemini-3.8-flash at level low (gemini-3.8-flash refuses MINIMAL; its
//      lowest level is low).
//
// agy is started with GOOGLE_GEMINI_BASE_URL pointing here, addressed by the
// relay's slug; all other requests (including the main conversation's model
// and level) pass through untouched.

import http from "node:http"
import https from "node:https"
import { createHash } from "node:crypto"

const LITE_MODEL = "gemini-3.1-flash-lite-preview"
const LITE_STABLE_MODEL = "gemini-3.1-flash-lite"
const LITE_STABLE_REWRITE = { model: LITE_STABLE_MODEL, thinkingLevel: null }
// Fallback when the relay lists neither LITE_MODEL nor LITE_STABLE_MODEL:
// the relay's nearest flash model, and the level that model accepts whatever
// agy asked (gemini-3.8-flash refuses MINIMAL; its lowest level is low).
const LITE_FALLBACK = { model: "gemini-3.8-flash", thinkingLevel: "low" }
const MODELS_TIMEOUT_MS = 5_000

const HOP_BY_HOP = /^(?:connection|keep-alive|proxy-authenticate|proxy-authorization|te|trailer|transfer-encoding|upgrade)$/i
const MAX_BUFFERED_BODY = 64 * 1024 * 1024

// Relay slug -> its { key, base }, one map for the proxy's life.
const targets = new Map()
// Relay slug -> { rewrite, at } once the listing is read (rewrite is
// { model, thinkingLevel } or null for passthrough), or { promise } while
// the read is pending.
const liteTargets = new Map()
// How long the fallback is kept before the model list is read again. Kept,
// not permanent: a relay that adds the lite model later, or a listing that
// failed once, must not keep lite calls on gemini-3.8-flash for the
// proxy's whole life. An answer that isn't the fallback stays.
const LITE_FALLBACK_TTL_MS = 60_000
let listening = null

function slugOf(relay) {
  const slug = createHash("sha256").update(`${relay.base}\n${relay.key}`).digest("hex").slice(0, 12)
  targets.set(slug, relay)
  return slug
}

// relayProxyBase is the base URL an agy of this relay is started with: this
// proxy, addressed by the relay's slug, or the relay itself when the proxy
// couldn't listen. Called on every spawn; the relay is filed once.
export function relayProxyBase(relay) {
  return listening ? `http://127.0.0.1:${listening}/${slugOf(relay)}` : relay.base
}

function refuse(res, status, message) {
  if (res.headersSent) {
    res.destroy()
    return
  }
  const body = JSON.stringify({ error: { code: status, message } })
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(body) })
  res.end(body)
}

// parseLiteGeneration parses a lite generation request path
// (/v1beta/models/<model>:<action>?query), null when it isn't one.
function parseLiteGeneration(pathAndQuery) {
  const match = /^(\/v1beta\/models\/)([^/:?]+)(:streamGenerateContent|:generateContent)(\?.*)?$/.exec(pathAndQuery)
  if (!match || match[2] !== LITE_MODEL) return null
  return { prefix: match[1], action: match[3], query: match[4] || "" }
}

// withLevel rewrites the body's thinkingConfig to level, keeping the rest
// (includeThoughts and anything else agy sent); a body that isn't JSON is
// sent unchanged.
function withLevel(body, level) {
  if (!level) return body
  let json
  try {
    json = JSON.parse(body.toString("utf8"))
  } catch {
    return body
  }
  if (!json || typeof json !== "object") return body
  const generation = json.generationConfig && typeof json.generationConfig === "object"
    ? json.generationConfig
    : (json.generationConfig = {})
  const thinking = generation.thinkingConfig && typeof generation.thinkingConfig === "object"
    ? { ...generation.thinkingConfig }
    : {}
  thinking.thinkingLevel = level
  delete thinking.thinkingBudget
  generation.thinkingConfig = thinking
  return Buffer.from(JSON.stringify(json), "utf8")
}

async function readBody(stream) {
  const chunks = []
  let size = 0
  for await (const chunk of stream) {
    size += chunk.length
    if (size > MAX_BUFFERED_BODY) throw new Error("request body too large")
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

// probeLiteTarget reads the relay's paginated model list and decides how to
// forward LITE_MODEL calls:
//   - null (passthrough) if LITE_MODEL is listed
//   - LITE_STABLE_REWRITE if only LITE_STABLE_MODEL is listed
//   - LITE_FALLBACK if neither is listed
// Throws if the listing fails or exceeds MODELS_TIMEOUT_MS.
async function probeLiteTarget(relay) {
  const ctl = new AbortController()
  const timer = setTimeout(() => ctl.abort(), MODELS_TIMEOUT_MS)
  try {
    let pageToken = ""
    let hasStable = false
    for (let page = 0; page < 20; page++) {
      const url = new URL(`${relay.base}/v1beta/models`)
      url.searchParams.set("pageSize", "1000")
      if (pageToken) url.searchParams.set("pageToken", pageToken)
      const res = await fetch(url, {
        headers: { accept: "application/json", "x-goog-api-key": relay.key },
        signal: ctl.signal,
      })
      if (!res.ok) throw new Error(`the model list answered HTTP ${res.status}`)
      const json = await res.json()
      for (const entry of (Array.isArray(json?.models) ? json.models : [])) {
        const name = typeof entry?.name === "string" ? entry.name
          : typeof entry?.id === "string" ? entry.id : ""
        const id = name.replace(/^models\//, "")
        if (id === LITE_MODEL) return null
        if (id === LITE_STABLE_MODEL) hasStable = true
      }
      pageToken = typeof json?.nextPageToken === "string" ? json.nextPageToken : ""
      if (!pageToken) break
    }
    return hasStable ? LITE_STABLE_REWRITE : LITE_FALLBACK
  } finally {
    clearTimeout(timer)
  }
}

// liteTarget is probeLiteTarget with the answer remembered. A listing that
// can't be read falls back to LITE_FALLBACK: lite calls happen in every
// conversation, and a failed read shouldn't delay the next one by
// MODELS_TIMEOUT_MS. The fallback alone expires (LITE_FALLBACK_TTL_MS), so
// the listing is read again and a relay that serves the lite model now is
// picked up without a restart.
function liteTarget(slug, relay) {
  const known = liteTargets.get(slug)
  if (known?.promise) return known.promise
  if (known && (known.rewrite !== LITE_FALLBACK || Date.now() - known.at < LITE_FALLBACK_TTL_MS)) {
    return Promise.resolve(known.rewrite)
  }
  const probe = probeLiteTarget(relay).catch(() => LITE_FALLBACK).then((rewrite) => {
    liteTargets.set(slug, { rewrite, at: Date.now() })
    return rewrite
  })
  liteTargets.set(slug, { promise: probe })
  return probe
}

async function onRequest(req, res) {
  const match = /^\/([0-9a-f]{12})(\/.*)$/.exec(req.url || "")
  const relay = match ? targets.get(match[1]) : null
  if (!relay) {
    refuse(res, 404, "agy-cli-relay proxy: unknown relay")
    return
  }
  let rest = match[2]
  let body = null
  if (req.method === "POST") {
    const liteCall = parseLiteGeneration(rest)
    if (liteCall) {
      try {
        body = await readBody(req)
      } catch (error) {
        refuse(res, 413, `agy-cli-relay proxy: ${error.message}`)
        return
      }
      const rewrite = await liteTarget(match[1], relay)
      if (rewrite) {
        body = withLevel(body, rewrite.thinkingLevel)
        rest = liteCall.prefix + rewrite.model + liteCall.action + liteCall.query
      }
    }
  }
  const target = new URL(relay.base + rest)
  const headers = {}
  for (const [name, value] of Object.entries(req.headers)) {
    if (HOP_BY_HOP.test(name) || /^host$/i.test(name)) continue
    headers[name] = value
  }
  if (body) headers["content-length"] = String(body.length)
  const transport = target.protocol === "https:" ? https : http
  const upstream = transport.request({
    protocol: target.protocol,
    hostname: target.hostname,
    port: target.port || undefined,
    method: req.method,
    path: target.pathname + target.search,
    headers,
  }, (answer) => {
    const outHeaders = {}
    for (const [name, value] of Object.entries(answer.headers)) {
      if (!HOP_BY_HOP.test(name)) outHeaders[name] = value
    }
    res.writeHead(answer.statusCode || 502, outHeaders)
    answer.pipe(res)
    answer.on("error", () => res.destroy())
  })
  upstream.on("error", (error) => refuse(res, 502, `agy-cli-relay proxy: ${error.message}`))
  res.on("close", () => {
    if (!res.writableEnded) upstream.destroy()
  })
  if (body) upstream.end(body)
  else req.pipe(upstream)
}

// Start once, at import: childEnv needs the base URL synchronously. A
// failure only means the rewrite is off and agy talks to the relay itself.
try {
  const server = http.createServer((req, res) => {
    onRequest(req, res).catch((error) => refuse(res, 502, `agy-cli-relay proxy: ${error.message}`))
  })
  await new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject)
      resolve()
    })
  })
  listening = server.address().port
  server.unref?.()
  if (process.env.AGY_RELAY_PROXY_LOG) {
    process.stderr.write(`agy-cli-relay proxy: 127.0.0.1:${listening}\n`)
  }
} catch {
  listening = null
}
