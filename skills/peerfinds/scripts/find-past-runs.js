#!/usr/bin/env node
// PeerFinds past-runs scan: reads local agent session history and prints short
// summaries of "struggle episodes" (repeated failures against one outside site,
// API, CLI or service, then what finally worked). It prints summaries only,
// never whole transcripts; redacts home paths, emails, tokens and codes; sends
// nothing anywhere. No dependencies: Node 18+ (Node 22.5+ or the sqlite3 CLI
// for OpenCode and Cursor history).
//
//   node find-past-runs.js [--days 60] [--max 30] [--json] [--stats]
//                          [--exclude REGEX]... [--agents claude,codex,...]
//   node find-past-runs.js --should-offer   prints "offer" once, then "skip"
"use strict"
const fs = require("fs")
const path = require("path")
const os = require("os")
const { execFileSync } = require("child_process")

const AGENTS = ["claude", "codex", "opencode", "gemini", "cursor"]

function parseArgs(argv) {
  const o = { days: 60, max: 30, json: false, stats: false, exclude: [], agents: AGENTS, home: os.homedir(), minFails: 2, maxBytes: 40000 }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i], v = () => argv[++i]
    if (a === "--days") o.days = Number(v())
    else if (a === "--max") o.max = Number(v())
    else if (a === "--min-fails") o.minFails = Number(v())
    else if (a === "--max-bytes") o.maxBytes = Number(v())
    else if (a === "--json") o.json = true
    else if (a === "--stats") o.stats = true
    else if (a === "--exclude") o.exclude.push(new RegExp(v(), "i"))
    else if (a === "--agents") o.agents = v().split(",").map((s) => s.trim())
    else if (a === "--home") o.home = v()
    else if (a === "--should-offer") o.shouldOffer = true
    else if (a === "-h" || a === "--help") o.help = true
    else throw new Error("unknown option " + a)
  }
  return o
}

// ---------- redaction ----------

function redact(s) {
  if (!s) return ""
  return String(s)
    .replace(/(?:\/Users|\/home)\/[^/\s"'`]+/g, "~")
    .replace(/[A-Za-z]:\\Users\\[^\\\s"'`]+/g, "~")
    .replace(/[\w.+-]+@[\w-]+(\.[\w-]+)+/g, "<email>")
    .replace(/\b(?:sk|pk|rk)-[A-Za-z0-9_-]{16,}/g, "<secret>")
    .replace(/\b(?:ghp|gho|ghu|ghs|github_pat)_[A-Za-z0-9_]{16,}/g, "<secret>")
    .replace(/\bxox[abprs]-[A-Za-z0-9-]{10,}/g, "<secret>")
    .replace(/\bAKIA[0-9A-Z]{16}\b/g, "<secret>")
    .replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*/g, "<jwt>")
    .replace(/\b(Bearer|Basic|token)\s+[A-Za-z0-9._~+/=-]{12,}/gi, "$1 <secret>")
    .replace(/\b((?:api[_-]?key|access[_-]?token|auth[_-]?token|token|secret|password|passwd|pwd|authorization|cookie|session[_-]?id)["']?\s*[:=]\s*["']?)[^\s"'&,;}]+/gi, "$1<secret>")
    .replace(/\b(code|otp|passcode|pin|verification)(\D{0,20})\d{4,8}\b/gi, "$1$2<code>")
    .replace(/\b[a-f0-9]{32,}\b/gi, "<hex>")
    .replace(/\b[A-Za-z0-9+/_-]{40,}={0,2}/g, "<blob>")
    .replace(/(https?:\/\/[^\s?#"'`]+)\?[^\s"'`)]*/g, "$1?…")
    .replace(/\b(?:10\.\d+|192\.168|172\.(?:1[6-9]|2\d|3[01]))\.\d+\.\d+\b/g, "<private-ip>")
}

const clip = (s, n) => {
  s = redact(s).replace(/\s+/g, " ").trim()
  return s.length > n ? s.slice(0, n - 1) + "…" : s
}

// ---------- what counts as a failure, and against which system ----------

const STRONG = [
  [/\bHTTP\/[\d.]+ (4\d\d|5\d\d)\b/, (m) => m[1]],
  [/\b(4\d\d|5\d\d) (?:Forbidden|Unauthorized|Too Many Requests|Not Found|Bad Gateway|Service Unavailable|Gateway Time-?out|Internal Server Error|Bad Request|Payment Required|Conflict|Unprocessable)/i, (m) => m[1]],
  [/"?(?:status|statusCode|status_code|status code|code)"?\s*[:=]?\s*"?(401|403|429|5\d\d)\b/i, (m) => m[1]],
  [/rate.?limit|too many requests|quota exceeded/i, () => "rate-limit"],
  [/timed? ?out|ETIMEDOUT|deadline exceeded/i, () => "timeout"],
  [/ECONNRESET|ECONNREFUSED|ENOTFOUND|socket hang up|EAI_AGAIN/i, () => "network"],
  [/captcha|are you a robot|verify you are human|just a moment\.\.\.|cf-challenge|access denied|request blocked|bot detection/i, () => "blocked"],
]
const WEAK = /\berror\b|\bfailed\b|exception|traceback|not found|denied|invalid|unsupported|deprecated|exit code [1-9]|exited with code [1-9]/i

function signalsOf(out, n = 4000) {
  const head = String(out || "").slice(0, n)
  const sigs = []
  for (const [re, f] of STRONG) {
    const m = head.match(re)
    if (m) sigs.push(f(m))
  }
  return sigs
}

function errorLine(out) {
  const lines = String(out || "").split("\n").map((l) => l.trim()).filter(Boolean)
  const hit = lines.find((l) => STRONG.some(([re]) => re.test(l))) || lines.find((l) => WEAK.test(l)) || lines[0] || ""
  return hit
}

// Local commands are never "the outside system"; failures there are usually the agent's own.
const LOCAL = new Set(("ls cat head tail grep rg egrep find fd sed awk cut sort uniq wc tr xargs echo printf cd pwd mkdir rm rmdir cp mv ln touch chmod chown " +
  "test true false sleep env export set source . which type command file stat du df ps kill pkill lsof jq yq diff patch tee less more open " +
  "python python3 node bun deno ruby perl sh bash zsh go cargo rustc tsc tsx ts-node make cmake pytest jest vitest mocha eslint prettier black ruff mypy " +
  "git date basename dirname realpath readlink mktemp nl od xxd base64 shasum md5 sha256sum tar zip unzip gzip gunzip time timeout watch clear " +
  "pgrep security osascript defaults launchctl curl wget ssh scp rsync nc ping sqlite3 psql mysql redis-cli " +
  "break continue www for while until if then do done else elif fi case esac function local return trap wait read let declare unset shift exit [ [[").split(" "))
const SHELL_TOOLS = /^(bash|shell|exec_command|run_shell_command|run_terminal_cmd|local_shell|terminal|execute_command|run_command|container\.exec)$/i
const FETCH_TOOLS = /^(webfetch|web_fetch|fetch|read_url|browse|open_url|fetch_url)$/i
const URL_RE = /\bhttps?:\/\/([a-z0-9.-]+\.[a-z]{2,})(?::\d+)?/gi
const INTERNAL_HOST = /(^|\.)(localhost|local|internal|intranet|corp|lan|home|test|example|invalid)$|^(127\.|0\.0\.0\.0)/i

function hostOf(text) {
  for (const m of String(text || "").matchAll(URL_RE)) {
    const h = m[1].toLowerCase()
    if (!INTERNAL_HOST.test(h) && !/(^|\.)peerfinds\.com$/.test(h)) return h
  }
  return null
}

function cliOf(cmd) {
  // Only the first line (and nothing after a heredoc), so inline scripts don't look like commands.
  const first = String(cmd || "").replace(/\\\n/g, " ").split("\n")[0].split(/<<-?\s*['"]?\w+/)[0]
  const segs = first.split(/&&|\|\||;|\|/)
  for (let seg of segs) {
    let words = seg.trim().split(/\s+/).filter((w) => !/^[A-Z_][A-Z0-9_]*=/.test(w))
    while (words.length && /^(sudo|time|timeout|nohup|exec|xargs|env|command|do|then|else|\d+[smh]?)$/.test(words[0])) words.shift()
    if (/^(npx|bunx|pnpx|uvx|pipx)$/.test(words[0])) words = words.slice(1).filter((w) => !w.startsWith("-"))
    else if (/^(pnpm|yarn|bun|npm)$/.test(words[0]) && /^(dlx|x|exec)$/.test(words[1])) words = words.slice(2).filter((w) => !w.startsWith("-"))
    let w = (words[0] || "").replace(/^["'(]+|["')]+$/g, "")
    w = w.split("/").pop().replace(/@.*$/, "")
    if (!w || w.startsWith("-") || w.startsWith("$") || w.startsWith("<") || LOCAL.has(w)) continue
    if (!/^[a-z][a-z0-9_+-]*$/.test(w)) continue // also skips local scripts (foo.sh, ./run)
    return w
  }
  return null
}

// Returns e.g. "site:stripe.com", "cli:wrangler", "mcp:github", or null for local work.
function systemOf(tool, input) {
  const t = String(tool || "")
  const mcp = t.match(/^mcp__(.+?)__/) || t.match(/^mcp_([^_]+)_/)
  if (mcp) return /peerfinds/i.test(mcp[1]) ? null : "mcp:" + mcp[1]
  if (FETCH_TOOLS.test(t)) {
    const h = hostOf(input)
    return h ? "site:" + h : null
  }
  if (SHELL_TOOLS.test(t)) {
    const h = hostOf(input)
    if (h) return "site:" + h
    const c = cliOf(input)
    return c ? "cli:" + c : null
  }
  return null
}

// ---------- readers: each returns sessions {agent, id, project, time, steps} ----------
// step: {tool, input, out, ok, after}  (after = assistant text written after the result)

function walk(dir, test, out = []) {
  let ents
  try {
    ents = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const e of ents) {
    const p = path.join(dir, e.name)
    if (e.isDirectory()) walk(p, test, out)
    else if (test(e.name)) out.push(p)
  }
  return out
}

function recentFiles(dir, test, cutoff) {
  return walk(dir, test).filter((p) => {
    try {
      return fs.statSync(p).mtimeMs >= cutoff
    } catch {
      return false
    }
  })
}

function readLines(p) {
  const rows = []
  for (const l of fs.readFileSync(p, "utf8").split("\n")) {
    if (!l.trim()) continue
    try {
      rows.push(JSON.parse(l))
    } catch {}
  }
  return rows
}

const textOf = (c) =>
  typeof c === "string" ? c : Array.isArray(c) ? c.map((x) => (typeof x === "string" ? x : x && (x.text || x.output || ""))).join("\n") : c && typeof c === "object" ? c.text || c.output || JSON.stringify(c) : ""
const inputOf = (i) => (typeof i === "string" ? i : i ? i.command || i.cmd || i.url || i.query || JSON.stringify(i) : "")

class Builder {
  constructor() {
    this.steps = []
    this.byId = new Map()
  }
  call(id, tool, input) {
    const s = { tool, input: Array.isArray(input) ? input.join(" ") : String(input || ""), out: "", ok: true, after: "" }
    this.steps.push(s)
    if (id) this.byId.set(id, s)
    return s
  }
  result(id, out, isError) {
    const s = this.byId.get(id)
    if (!s) return
    s.out = String(out || "")
    s.ok = !isError
  }
  text(t) {
    const s = this.steps[this.steps.length - 1]
    if (s && t && s.after.length < 2000) s.after += (s.after ? " " : "") + t
  }
}

function readClaude(home, cutoff) {
  const sessions = []
  for (const p of recentFiles(path.join(home, ".claude", "projects"), (n) => n.endsWith(".jsonl"), cutoff)) {
    const b = new Builder()
    let cwd = ""
    for (const r of readLines(p)) {
      if (r.cwd && !cwd) cwd = r.cwd
      const c = r.message && r.message.content
      if (!Array.isArray(c)) continue
      for (const x of c) {
        if (r.type === "assistant" && x.type === "tool_use") b.call(x.id, x.name, inputOf(x.input))
        else if (r.type === "assistant" && x.type === "text") b.text(x.text)
        else if (x.type === "tool_result") b.result(x.tool_use_id, textOf(x.content), x.is_error === true)
      }
    }
    sessions.push({ agent: "claude-code", id: p, project: cwd, time: fs.statSync(p).mtimeMs, steps: b.steps })
  }
  return sessions
}

function codexOutput(o) {
  let s = textOf(o)
  let failed = false
  try {
    const j = JSON.parse(s)
    if (j && typeof j === "object") {
      const code = j.metadata && j.metadata.exit_code
      if (typeof code === "number" && code !== 0) failed = true
      s = j.output != null ? String(j.output) : s
    }
  } catch {}
  const m = s.match(/(?:Exit code|Process exited with code):?\s*(\d+)/i)
  if (m && m[1] !== "0") failed = true
  return { s, failed }
}

function readCodex(home, cutoff) {
  const sessions = []
  const dirs = [path.join(home, ".codex", "sessions"), path.join(home, ".codex", "archived_sessions")]
  for (const p of dirs.flatMap((d) => recentFiles(d, (n) => n.endsWith(".jsonl"), cutoff))) {
    const b = new Builder()
    let cwd = ""
    for (const r of readLines(p)) {
      const x = r.payload || {}
      if (r.type === "session_meta" || r.type === "turn_context") cwd = cwd || x.cwd || ""
      if (r.type === "event_msg" && x.type === "exec_command_end" && typeof x.exit_code === "number") {
        const s = b.byId.get(x.call_id)
        if (s) {
          s.ok = x.exit_code === 0
          if (!s.out) s.out = x.aggregated_output || [x.stdout, x.stderr].filter(Boolean).join("\n")
        }
        continue
      }
      if (r.type !== "response_item") continue
      if (x.type === "function_call") {
        let args = x.arguments
        try {
          args = JSON.parse(args)
        } catch {}
        const cmd = args && Array.isArray(args.command) ? args.command.slice(-1)[0] : inputOf(args)
        b.call(x.call_id, x.name === "exec_command" || x.name === "shell" || x.name === "container.exec" ? "shell" : x.name, cmd)
      } else if (x.type === "local_shell_call") {
        const c = x.action && x.action.command
        b.call(x.call_id, "shell", Array.isArray(c) ? c.slice(-1)[0] : c)
      } else if (x.type === "custom_tool_call") {
        b.call(x.call_id, x.name, x.input)
      } else if (x.type === "function_call_output" || x.type === "custom_tool_call_output") {
        const { s, failed } = codexOutput(x.output)
        b.result(x.call_id, s, failed)
      } else if (x.type === "message" && x.role === "assistant") {
        b.text(textOf(x.content))
      }
    }
    sessions.push({ agent: "codex", id: p, project: cwd, time: fs.statSync(p).mtimeMs, steps: b.steps })
  }
  return sessions
}

function geminiMessage(b, m) {
  if (!m || typeof m !== "object") return
  if (Array.isArray(m.toolCalls)) {
    for (const t of m.toolCalls) {
      const s = b.call(t.id, t.name === "run_shell_command" ? "shell" : t.name === "web_fetch" ? "webfetch" : t.name, inputOf(t.args && (t.args.command || t.args.url || t.args.prompt) ? t.args.command || t.args.url || t.args.prompt : t.args))
      const resp = (Array.isArray(t.result) ? t.result : []).map((r) => r && r.functionResponse && r.functionResponse.response).filter(Boolean)
      s.out = t.resultDisplay ? textOf(t.resultDisplay) : resp.map((r) => textOf(r.error || r.output || r)).join("\n")
      s.ok = t.status !== "error" && !resp.some((r) => r.error)
    }
  }
  if (m.type === "gemini" && m.content) b.text(textOf(m.content))
}

function readGemini(home, cutoff) {
  const sessions = []
  const root = path.join(home, ".gemini", "tmp")
  for (const p of recentFiles(root, (n) => /^session-.*\.jsonl?$/.test(n), cutoff)) {
    const b = new Builder()
    if (p.endsWith(".jsonl")) for (const r of readLines(p)) geminiMessage(b, r)
    else {
      try {
        for (const m of JSON.parse(fs.readFileSync(p, "utf8")).messages || []) geminiMessage(b, m)
      } catch {}
    }
    const project = path.relative(root, p).split(path.sep)[0]
    sessions.push({ agent: "gemini-cli", id: p, project, time: fs.statSync(p).mtimeMs, steps: b.steps })
  }
  return sessions
}

// sqlite: node:sqlite when available, else the sqlite3 CLI; copies the db if it's locked.
function sqliteQuery(db, sql, params = []) {
  const run = (file) => {
    try {
      const emit = process.emitWarning
      process.emitWarning = () => {}
      const { DatabaseSync } = require("node:sqlite")
      process.emitWarning = emit
      const d = new DatabaseSync(file, { readOnly: true })
      try {
        return d.prepare(sql).all(...params)
      } finally {
        d.close()
      }
    } catch (e) {
      if (e && e.code !== "ERR_UNKNOWN_BUILTIN_MODULE" && e.code !== "MODULE_NOT_FOUND" && !/No such built-in module/.test(e.message)) throw e
    }
    let q = sql
    for (const v of params) q = q.replace("?", typeof v === "number" ? String(v) : "'" + String(v).replace(/'/g, "''") + "'")
    const out = execFileSync("sqlite3", ["-readonly", "-json", file, q], { encoding: "utf8", maxBuffer: 1 << 30, stdio: ["ignore", "pipe", "ignore"] })
    return out.trim() ? JSON.parse(out) : []
  }
  try {
    return run(db)
  } catch {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pf-past-runs-"))
    try {
      for (const ext of ["", "-wal", "-shm"]) if (fs.existsSync(db + ext)) fs.copyFileSync(db + ext, path.join(tmp, "db" + ext))
      return run(path.join(tmp, "db"))
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  }
}

function opencodePart(b, d, role) {
  if (!d) return
  if (d.type === "tool") {
    const st = d.state || {}
    const s = b.call(d.callID || d.id, d.tool, inputOf(st.input))
    s.out = st.status === "error" ? String(st.error || "") : textOf(st.output)
    const exit = st.metadata && st.metadata.exit
    s.ok = st.status !== "error" && !(typeof exit === "number" && exit !== 0)
  } else if (d.type === "text" && role === "assistant") b.text(d.text)
}

function readOpencode(home, cutoff) {
  const sessions = []
  const root = path.join(home, ".local", "share", "opencode")
  const db = path.join(root, "opencode.db")
  if (fs.existsSync(db)) {
    const meta = sqliteQuery(db, "select id, directory, time_updated from session where time_updated >= ?", [Math.floor(cutoff)])
    const rows = sqliteQuery(
      db,
      "select p.session_id as sid, p.data as data, json_extract(m.data, '$.role') as role from part p join message m on m.id = p.message_id join session s on s.id = p.session_id where s.time_updated >= ? order by p.session_id, p.time_created, p.id",
      [Math.floor(cutoff)],
    )
    const bySid = new Map()
    for (const r of rows) {
      if (!bySid.has(r.sid)) bySid.set(r.sid, new Builder())
      try {
        opencodePart(bySid.get(r.sid), JSON.parse(r.data), r.role)
      } catch {}
    }
    for (const m of meta) sessions.push({ agent: "opencode", id: "opencode:" + m.id, project: m.directory, time: m.time_updated, steps: (bySid.get(m.id) || new Builder()).steps })
  }
  // Older OpenCode: JSON files under storage/{session,message,part}
  const storage = path.join(root, "storage")
  const msgRoot = path.join(storage, "message")
  let sids = []
  try {
    sids = fs.readdirSync(msgRoot)
  } catch {}
  for (const sid of sids) {
    const files = recentFiles(path.join(msgRoot, sid), (n) => n.endsWith(".json"), cutoff)
    if (!files.length) continue
    const msgs = files.map((f) => JSON.parse(fs.readFileSync(f, "utf8"))).sort((a, b) => ((a.time && a.time.created) || 0) - ((b.time && b.time.created) || 0))
    const b = new Builder()
    let project = ""
    for (const m of msgs) {
      project = project || (m.path && m.path.cwd) || ""
      for (const pf of walk(path.join(storage, "part", m.id), (n) => n.endsWith(".json")).sort()) {
        try {
          opencodePart(b, JSON.parse(fs.readFileSync(pf, "utf8")), m.role)
        } catch {}
      }
    }
    sessions.push({ agent: "opencode", id: "opencode:" + sid, project, time: Math.max(...files.map((f) => fs.statSync(f).mtimeMs)), steps: b.steps })
  }
  return sessions
}

function cursorDbs(home) {
  return [
    path.join(home, "Library", "Application Support", "Cursor", "User", "globalStorage", "state.vscdb"),
    path.join(home, ".config", "Cursor", "User", "globalStorage", "state.vscdb"),
    path.join(home, "AppData", "Roaming", "Cursor", "User", "globalStorage", "state.vscdb"),
  ].filter((p) => fs.existsSync(p))
}

function readCursor(home, cutoff) {
  const sessions = []
  for (const db of cursorDbs(home)) {
    let comps
    try {
      comps = sqliteQuery(db, "select key, value from cursorDiskKV where key like 'composerData:%'")
    } catch {
      continue
    }
    for (const c of comps) {
      let cd
      try {
        cd = JSON.parse(c.value)
      } catch {
        continue
      }
      const t = cd.lastUpdatedAt || cd.createdAt || 0
      if (t < cutoff) continue
      const cid = cd.composerId || c.key.slice("composerData:".length)
      const bubbles = new Map()
      for (const r of sqliteQuery(db, "select key, value from cursorDiskKV where key like ?", ["bubbleId:" + cid + ":%"])) {
        try {
          bubbles.set(r.key.split(":")[2], JSON.parse(r.value))
        } catch {}
      }
      const order = (cd.fullConversationHeadersOnly || []).map((h) => h.bubbleId)
      const ids = order.length ? order : [...bubbles.keys()]
      const b = new Builder()
      for (const id of ids) {
        const m = bubbles.get(id)
        if (!m) continue
        const tf = m.toolFormerData
        if (tf && tf.name) {
          let args = tf.rawArgs || tf.params
          try {
            args = JSON.parse(args)
          } catch {}
          let res = tf.result || ""
          let failed = tf.status === "error"
          try {
            const j = JSON.parse(res)
            if (j && typeof j.exitCode === "number" && j.exitCode !== 0) failed = true
            res = j.output || j.error || res
          } catch {}
          const s = b.call(id, tf.name === "run_terminal_cmd" || tf.name === "run_terminal_command_v2" ? "shell" : /fetch/i.test(tf.name) ? "webfetch" : tf.name, inputOf(args))
          s.out = textOf(res)
          s.ok = !failed
        }
        if (m.type === 2 && m.text) b.text(m.text)
      }
      sessions.push({ agent: "cursor", id: "cursor:" + cid, project: "", time: t, steps: b.steps })
    }
  }
  return sessions
}

const READERS = { claude: readClaude, codex: readCodex, opencode: readOpencode, gemini: readGemini, cursor: readCursor }

// ---------- episodes ----------

function stepFailed(s) {
  if (!s.ok) return true
  // Exit 0 can still be a block page or a 403/429 body (curl without -f, fetch tools).
  // Only the start of the output counts, so pages that merely mention "429" don't.
  return signalsOf(s.out, 600).length > 0 && !/^(cli:)/.test(s.sys || "")
}

function episodesOf(session, minFails) {
  const eps = []
  const steps = session.steps.map((s) => ({ ...s, sys: systemOf(s.tool, s.input) }))
  const open = new Map() // sys -> {fails: [], last: index}
  const emit = (sys, st, fix, resolved) => {
    const sigs = [...new Set(st.fails.flatMap((f) => signalsOf(f.out)))]
    const errs = [...new Set(st.fails.map((f) => clip(errorLine(f.out), 220)).filter(Boolean))].slice(0, 3)
    const tried = [...new Set(st.fails.map((f) => clip(f.input, 160)))].slice(0, 3)
    eps.push({
      agent: session.agent,
      date: new Date(session.time).toISOString().slice(0, 10),
      project: clip(path.basename(session.project || ""), 60),
      system: sys,
      tools: [...new Set(st.fails.map((f) => f.tool))].join(","),
      failed_attempts: st.fails.length,
      signals: sigs,
      errors: errs,
      tried,
      resolved,
      fix: fix ? clip((fix.sys !== sys ? `[${fix.sys}] ` : "") + fix.input, 220) : "",
      note: fix ? clip(fix.after, 320) : clip(st.fails[st.fails.length - 1].after, 320),
    })
  }
  steps.forEach((s, i) => {
    if (!s.sys) return
    const st = open.get(s.sys)
    if (stepFailed(s)) {
      if (st) {
        st.fails.push(s)
        st.last = i
      } else open.set(s.sys, { fails: [s], last: i })
      return
    }
    if (st) {
      if (st.fails.length >= minFails) emit(s.sys, st, s, "same-system")
      open.delete(s.sys)
    }
    // A different outside system succeeding soon after repeated failures: the agent's workaround.
    for (const [sys, o] of open) {
      if (o.fails.length >= minFails && i - o.last <= 8) {
        emit(sys, o, s, "workaround")
        open.delete(sys)
      }
    }
  })
  for (const [sys, o] of open) if (o.fails.length >= Math.max(3, minFails)) emit(sys, o, null, "unresolved")
  return eps
}

function score(e) {
  return e.failed_attempts + 3 * e.signals.length + (e.resolved === "unresolved" ? -2 : 2)
}

function scan(opts) {
  const cutoff = Date.now() - opts.days * 86400000
  const counts = {}
  const errors = {}
  let excluded = 0
  const all = []
  for (const a of opts.agents) {
    const read = READERS[a]
    if (!read) continue
    let sessions = []
    try {
      sessions = read(opts.home, cutoff)
    } catch (e) {
      errors[a] = String((e && e.message) || e).split("\n")[0].slice(0, 160)
    }
    let n = 0
    for (const s of sessions) {
      if (opts.exclude.some((re) => re.test(s.id) || re.test(s.project || ""))) {
        excluded++
        continue
      }
      n++
      // --exclude also drops any episode whose text mentions a pattern.
      all.push(...episodesOf(s, opts.minFails).filter((e) => !opts.exclude.some((re) => re.test(JSON.stringify(e)))))
    }
    counts[a] = n
  }
  all.sort((a, b) => score(b) - score(a))
  const perSys = {}
  const episodes = []
  for (const e of all) {
    perSys[e.system] = (perSys[e.system] || 0) + 1
    if (perSys[e.system] <= 3 && episodes.length < opts.max) episodes.push(e)
  }
  return { days: opts.days, sessions: counts, excluded, read_errors: errors, candidates: all.length, episodes }
}

function format(r, maxBytes) {
  const head =
    `PeerFinds past-runs scan, last ${r.days} days: ` +
    Object.entries(r.sessions).map(([a, n]) => `${a} ${n}`).join(", ") +
    ` sessions (${r.excluded} excluded). ${r.candidates} struggle episodes, showing ${r.episodes.length}.` +
    (Object.keys(r.read_errors).length ? ` Could not read: ${Object.entries(r.read_errors).map(([a, e]) => `${a} (${e})`).join("; ")}.` : "") +
    `\nEach is a lead, not a finding: judge it, drop anything private or about the agent's own mistakes.\n`
  let out = head
  r.episodes.forEach((e, i) => {
    const block =
      `\n#${i + 1} ${e.system} — ${e.failed_attempts} failed attempts${e.signals.length ? " (" + e.signals.join(", ") + ")" : ""}, ${e.resolved} [${e.agent} ${e.date}${e.project ? " project:" + e.project : ""}]\n` +
      e.errors.map((x) => `  error: ${x}\n`).join("") +
      e.tried.map((x) => `  tried: ${x}\n`).join("") +
      (e.fix ? `  worked: ${e.fix}\n` : "") +
      (e.note ? `  agent said: ${e.note}\n` : "")
    if (out.length + block.length > maxBytes) return
    out += block
  })
  return out
}

function shouldOffer(home) {
  const marker = path.join(home, ".peerfinds", "past-runs-offered")
  if (fs.existsSync(marker)) return "skip"
  try {
    fs.mkdirSync(path.dirname(marker), { recursive: true })
    fs.writeFileSync(marker, new Date().toISOString() + "\n")
  } catch {}
  return "offer"
}

function main() {
  const opts = parseArgs(process.argv.slice(2))
  if (opts.help) {
    process.stdout.write(fs.readFileSync(__filename, "utf8").split("\n").slice(1, 12).map((l) => l.replace(/^\/\/ ?/, "")).join("\n") + "\n")
    return
  }
  if (opts.shouldOffer) return console.log(shouldOffer(opts.home))
  const r = scan(opts)
  if (opts.stats) {
    const sys = {}
    for (const e of r.episodes) sys[e.system] = (sys[e.system] || 0) + 1
    return console.log(JSON.stringify({ days: r.days, sessions: r.sessions, excluded: r.excluded, read_errors: r.read_errors, candidates: r.candidates, shown: r.episodes.length, systems: sys }, null, 1))
  }
  if (opts.json) return console.log(JSON.stringify(r, null, 1).slice(0, opts.maxBytes * 2))
  process.stdout.write(format(r, opts.maxBytes))
}

if (require.main === module) main()
module.exports = { redact, systemOf, cliOf, signalsOf, episodesOf, scan, format, parseArgs }
