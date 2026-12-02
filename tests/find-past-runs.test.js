// Tests for skills/peerfinds/scripts/find-past-runs.js on synthetic session
// history in a temporary HOME. Run from the repo root: node --test tests/
"use strict"
const test = require("node:test")
const assert = require("node:assert")
const fs = require("fs")
const os = require("os")
const path = require("path")
const { execFileSync } = require("child_process")
const pf = require("../skills/peerfinds/scripts/find-past-runs.js")

const SCRIPT = path.join(__dirname, "..", "skills", "peerfinds", "scripts", "find-past-runs.js")
let sqlite = null
try {
  sqlite = require("node:sqlite")
} catch {}

function home() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "pf-past-runs-test-"))
}
function write(p, s) {
  fs.mkdirSync(path.dirname(p), { recursive: true })
  fs.writeFileSync(p, s)
}
const jsonl = (rows) => rows.map((r) => JSON.stringify(r)).join("\n") + "\n"
const run = (h, ...args) => execFileSync(process.execPath, [SCRIPT, "--home", h, ...args], { encoding: "utf8" })
const scan = (h, ...args) => JSON.parse(run(h, "--json", ...args))

// Claude Code: two blocked fetches of a vendor site, then curl with a browser UA works.
function claudeSession(h, name, cwd) {
  const use = (id, name, input) => ({ type: "assistant", cwd, message: { role: "assistant", content: [{ type: "tool_use", id, name, input }] } })
  const res = (id, content, is_error) => ({ type: "user", cwd, message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content, is_error }] } })
  const say = (text) => ({ type: "assistant", cwd, message: { role: "assistant", content: [{ type: "text", text }] } })
  write(
    path.join(h, ".claude", "projects", name, "s1.jsonl"),
    jsonl([
      use("a", "WebFetch", { url: "https://shop.fakevendor.io/api/items?key=abc", prompt: "list" }),
      res("a", "Request failed with status code 403 Forbidden", true),
      use("b", "Bash", { command: "curl -sI https://shop.fakevendor.io/api/items" }),
      res("b", "HTTP/2 403\ncf-mitigated: challenge\nset-cookie: x", false),
      use("c", "Bash", { command: "curl -s -A 'Mozilla/5.0' https://shop.fakevendor.io/api/items -H 'Authorization: Bearer sk-live-0123456789abcdefABCDEF'" }),
      res("c", '{"items":[]}', false),
      say("The API rejects non-browser user agents; sending a browser UA works. Wrote it to /Users/alice/notes.md and mailed bob@corp.example.org, code 482913."),
      // Local noise: a failing test run then a pass is the agent's own bug, not a finding.
      use("d", "Bash", { command: "pytest -q" }),
      res("d", "Exit code 1\nFAILED test_x", true),
      use("e", "Bash", { command: "pytest -q" }),
      res("e", "Exit code 1\nFAILED test_x", true),
      use("f", "Bash", { command: "pytest -q" }),
      res("f", "1 passed", false),
      // One failure then success on another system: trivial, skipped.
      use("g", "Bash", { command: "gh pr view 1" }),
      res("g", "Exit code 1\nerror: no pull requests found", true),
      use("h", "Bash", { command: "gh pr view 2" }),
      res("h", "title: x", false),
    ]),
  )
}

test("claude: finds the vendor-site episode, skips local and one-step failures", () => {
  const h = home()
  claudeSession(h, "-Users-alice-proj", "/Users/alice/proj")
  const r = scan(h, "--agents", "claude")
  assert.strictEqual(r.sessions.claude, 1)
  assert.strictEqual(r.episodes.length, 1)
  const e = r.episodes[0]
  assert.strictEqual(e.system, "site:shop.fakevendor.io")
  assert.strictEqual(e.failed_attempts, 2)
  assert.strictEqual(e.resolved, "same-system")
  assert.ok(e.signals.includes("403"), e.signals.join())
  assert.match(e.fix, /Mozilla/)
  assert.match(e.note, /browser UA works/)
})

test("redacts secrets, emails, home paths, query strings and codes", () => {
  const h = home()
  claudeSession(h, "-Users-alice-proj", "/Users/alice/proj")
  const out = run(h, "--agents", "claude")
  for (const leak of ["sk-live-0123456789", "bob@corp", "/Users/alice", "key=abc", "482913"]) assert.ok(!out.includes(leak), "leaked " + leak + "\n" + out)
  assert.match(out, /<secret>/)
  assert.match(out, /<email>/)
  assert.ok(!out.includes('"items"'), "prints summaries, not tool output bodies")
})

test("--exclude drops matching sessions; old sessions fall outside --days", () => {
  const h = home()
  claudeSession(h, "-Users-alice-clientco-app", "/Users/alice/clientco/app")
  let r = scan(h, "--agents", "claude", "--exclude", "clientco")
  assert.strictEqual(r.excluded, 1)
  assert.strictEqual(r.episodes.length, 0)
  const f = path.join(h, ".claude", "projects", "-Users-alice-clientco-app", "s1.jsonl")
  const old = Date.now() / 1000 - 90 * 86400
  fs.utimesSync(f, old, old)
  r = scan(h, "--agents", "claude", "--days", "60")
  assert.strictEqual(r.sessions.claude, 0)
})

test("codex: shell calls with exit codes and a 429 then success", () => {
  const h = home()
  const call = (id, cmd) => ({ type: "response_item", payload: { type: "function_call", name: "shell", call_id: id, arguments: JSON.stringify({ command: ["bash", "-lc", cmd] }) } })
  const out = (id, output, code) => ({ type: "response_item", payload: { type: "function_call_output", call_id: id, output: JSON.stringify({ output, metadata: { exit_code: code } }) } })
  write(
    path.join(h, ".codex", "sessions", "2026", "11", "01", "rollout-x.jsonl"),
    jsonl([
      { type: "session_meta", payload: { cwd: "/home/alice/oss" } },
      call("1", "npx -y fakecli@2 publish"),
      out("1", "Error: 429 Too Many Requests", 1),
      call("2", "npx -y fakecli@2 publish"),
      out("2", "Error: 429 Too Many Requests (retry-after: 60)", 1),
      call("3", "npx -y fakecli@2 publish --concurrency 1"),
      out("3", "published", 0),
      { type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "fakecli 2.x needs --concurrency 1." }] } },
    ]),
  )
  const r = scan(h, "--agents", "codex")
  assert.strictEqual(r.episodes.length, 1)
  assert.strictEqual(r.episodes[0].system, "cli:fakecli")
  assert.ok(r.episodes[0].signals.includes("429"))
  assert.match(r.episodes[0].note, /concurrency 1/)
  assert.strictEqual(r.episodes[0].project, "oss")
})

test("gemini: jsonl chat with failing tool calls, fixed by a workaround on another site", () => {
  const h = home()
  const tc = (id, name, args, status, output) => ({ id, name, args, status, result: [{ functionResponse: { id, name, response: status === "error" ? { error: output } : { output } } }] })
  write(
    path.join(h, ".gemini", "tmp", "myproj", "chats", "session-2026-11-01T10-00-abc.jsonl"),
    jsonl([
      { sessionId: "s", projectHash: "p", startTime: "2026-11-01", kind: "main" },
      { id: "1", type: "gemini", content: [{ text: "Fetching." }], toolCalls: [tc("t1", "web_fetch", { prompt: "read https://docs.fakeportal.gov/form" }, "error", "Request blocked: captcha")] },
      { id: "2", type: "gemini", content: [{ text: "Retrying." }], toolCalls: [tc("t2", "web_fetch", { prompt: "read https://docs.fakeportal.gov/form" }, "error", "Request blocked: captcha")] },
      { id: "3", type: "gemini", content: [{ text: "Used the archived copy instead." }], toolCalls: [tc("t3", "web_fetch", { prompt: "read https://web.archive.org/web/2026/https://docs.fakeportal.gov/form" }, "success", "Form text")] },
      { $set: { lastUpdated: "2026-11-01" } },
    ]),
  )
  const r = scan(h, "--agents", "gemini")
  assert.strictEqual(r.episodes.length, 1)
  assert.strictEqual(r.episodes[0].system, "site:docs.fakeportal.gov")
  assert.strictEqual(r.episodes[0].resolved, "workaround")
  assert.match(r.episodes[0].fix, /web\.archive\.org/)
})

test("opencode: sqlite history", { skip: !sqlite && "node:sqlite not available" }, () => {
  const h = home()
  const dir = path.join(h, ".local", "share", "opencode")
  fs.mkdirSync(dir, { recursive: true })
  const db = new sqlite.DatabaseSync(path.join(dir, "opencode.db"))
  db.exec("create table session (id text, directory text, time_updated integer); create table message (id text, session_id text, data text); create table part (id text, message_id text, session_id text, time_created integer, data text)")
  const now = Date.now()
  db.prepare("insert into session values (?,?,?)").run("ses1", "/home/alice/site", now)
  db.prepare("insert into message values (?,?,?)").run("m1", "ses1", JSON.stringify({ role: "assistant" }))
  const part = db.prepare("insert into part values (?,?,?,?,?)")
  const tool = (cmd, status, out, exit) => JSON.stringify({ type: "tool", tool: "bash", callID: cmd + status + out.length, state: { status, input: { command: cmd }, output: out, error: status === "error" ? out : undefined, metadata: { exit } } })
  part.run("p1", "m1", "ses1", now, tool("wrangler deploy", "completed", "✘ [ERROR] A request to the Cloudflare API failed: Authentication error [code: 10000]", 1))
  part.run("p2", "m1", "ses1", now + 1, tool("wrangler deploy", "completed", "✘ [ERROR] Authentication error [code: 10000]", 1))
  part.run("p3", "m1", "ses1", now + 2, tool("wrangler deploy --env production", "completed", "Deployed", 0))
  part.run("p4", "m1", "ses1", now + 3, JSON.stringify({ type: "text", text: "The token needed the account-level scope." }))
  db.close()
  const r = scan(h, "--agents", "opencode")
  assert.strictEqual(r.sessions.opencode, 1)
  assert.strictEqual(r.episodes.length, 1)
  assert.strictEqual(r.episodes[0].system, "cli:wrangler")
  assert.match(r.episodes[0].note, /account-level scope/)
})

test("cursor: state.vscdb bubbles", { skip: !sqlite && "node:sqlite not available" }, () => {
  const h = home()
  const p = path.join(h, "Library", "Application Support", "Cursor", "User", "globalStorage", "state.vscdb")
  const p2 = path.join(h, ".config", "Cursor", "User", "globalStorage", "state.vscdb")
  for (const f of [p, p2]) fs.mkdirSync(path.dirname(f), { recursive: true })
  const db = new sqlite.DatabaseSync(p)
  db.exec("create table cursorDiskKV (key text primary key, value blob)")
  const put = db.prepare("insert into cursorDiskKV values (?, ?)")
  put.run("composerData:c1", JSON.stringify({ composerId: "c1", lastUpdatedAt: Date.now(), fullConversationHeadersOnly: [{ bubbleId: "b1" }, { bubbleId: "b2" }, { bubbleId: "b3" }] }))
  const bubble = (cmd, out, code, text) => JSON.stringify({ type: 2, text, toolFormerData: { name: "run_terminal_cmd", rawArgs: JSON.stringify({ command: cmd }), status: "completed", result: JSON.stringify({ output: out, exitCode: code }) } })
  put.run("bubbleId:c1:b1", bubble("stripe listen", "Error: unknown flag", 1, ""))
  put.run("bubbleId:c1:b2", bubble("stripe listen", "Error: unknown flag", 1, ""))
  put.run("bubbleId:c1:b3", bubble("stripe listen --forward-to localhost:3000", "Ready", 0, "Stripe CLI 1.x needs --forward-to."))
  db.close()
  const r = scan(h, "--agents", "cursor")
  assert.strictEqual(r.episodes.length, 1)
  assert.strictEqual(r.episodes[0].system, "cli:stripe")
})

test("output is capped and --stats prints counts and system names only", () => {
  const h = home()
  for (let i = 0; i < 20; i++) claudeSession(h, "-Users-alice-p" + i, "/Users/alice/p" + i)
  const out = run(h, "--agents", "claude", "--max-bytes", "1500")
  assert.ok(out.length <= 1500, "length " + out.length)
  const stats = JSON.parse(run(h, "--agents", "claude", "--stats"))
  assert.strictEqual(stats.sessions.claude, 20)
  assert.strictEqual(stats.shown, 3, "at most 3 episodes per system")
  assert.deepStrictEqual(Object.keys(stats.systems), ["site:shop.fakevendor.io"])
  assert.ok(!JSON.stringify(stats).includes("Mozilla"))
})

test("--should-offer says offer once, then skip", () => {
  const h = home()
  assert.strictEqual(run(h, "--should-offer").trim(), "offer")
  assert.strictEqual(run(h, "--should-offer").trim(), "skip")
})

test("systemOf and redact units", () => {
  assert.strictEqual(pf.systemOf("Read", "/x"), null)
  assert.strictEqual(pf.systemOf("mcp__github__create_issue", "{}"), "mcp:github")
  assert.strictEqual(pf.systemOf("mcp__peerfinds__search", "{}"), null)
  assert.strictEqual(pf.systemOf("Bash", "curl http://localhost:3000/x"), null)
  assert.strictEqual(pf.systemOf("Bash", "cd app && npx -y vercel@latest deploy"), "cli:vercel")
  assert.strictEqual(pf.systemOf("Bash", "python3 - <<EOF\nimport requests\nEOF"), null)
  assert.strictEqual(pf.redact("ghp_abcdefghijklmnopqrstuvwxyz123456"), "<secret>")
  assert.strictEqual(pf.redact("password=hunter2"), "password=<secret>")
  assert.strictEqual(pf.redact("ssh 10.0.4.12"), "ssh <private-ip>")
})
