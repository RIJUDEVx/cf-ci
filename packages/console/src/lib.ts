/**
 * Pure logic of the console page, as the page's own source text. The page embeds this exact string and the tests
 * evaluate this exact string, so nothing the tests check is a copy. Plain JavaScript, no DOM, no types, no backticks,
 * no template interpolation: it is written with String.raw so backslashes reach the browser unchanged.
 */
export const libScript = String.raw`
const LOG_ROW_PX = 20;
const TERMINAL_STATUSES = ["success", "failure", "cancelled", "rejected"];

function safeDecode(text) {
  try { return decodeURIComponent(text); } catch (error) { return text; }
}

// #/run/<id>?job=&key=&step=&line=   #/caches?repository=   #/runs?repository=   #/dispatch   #/schedules?repository=   #/stats?repository=   #/audit?repository=&action=
function parseRoute(hash) {
  const raw = String(hash || "").replace(/^#/, "");
  const cut = raw.indexOf("?");
  const path = cut < 0 ? raw : raw.slice(0, cut);
  const params = new URLSearchParams(cut < 0 ? "" : raw.slice(cut + 1));
  const parts = path.split("/").filter(Boolean).map(safeDecode);
  const get = (name) => params.get(name) || "";
  if (parts[0] === "run" && parts[1]) {
    return { view: "run", id: parts[1], job: get("job"), key: get("key"), step: get("step"), line: get("line") };
  }
  if (parts[0] === "dispatch") return { view: "dispatch" };
  if (parts[0] === "schedules") return { view: "schedules", repository: get("repository") };
  if (parts[0] === "caches") return { view: "caches", repository: get("repository") };
  if (parts[0] === "stats") return { view: "stats", repository: get("repository") };
  if (parts[0] === "audit") return { view: "audit", repository: get("repository"), action: get("action") };
  return { view: "runs", repository: get("repository") };
}

function routeHash(route) {
  if (route.view === "dispatch") return "#/dispatch";
  if (route.view === "run") {
    const params = new URLSearchParams();
    for (const name of ["job", "key", "step", "line"]) if (route[name]) params.set(name, route[name]);
    const query = params.toString();
    return "#/run/" + encodeURIComponent(route.id) + (query ? "?" + query : "");
  }
  if (route.view === "audit") {
    const params = new URLSearchParams();
    if (route.repository) params.set("repository", route.repository);
    if (route.action) params.set("action", route.action);
    const query = params.toString();
    return "#/audit" + (query ? "?" + query : "");
  }
  const query = route.repository ? "?repository=" + encodeURIComponent(route.repository) : "";
  if (route.view === "schedules") return "#/schedules" + query;
  if (route.view === "stats") return "#/stats" + query;
  return route.view === "caches" ? "#/caches" + query : "#/runs" + query;
}

// Turns terminal output into text segments. Every segment's text is plain data: no markup is ever produced, and the
// only classes are from a fixed set (ansi-bold, ansi-fg0..ansi-fg15). Cursor movement, OSC (links, titles) and other
// escapes are dropped; remaining C0 controls are dropped so nothing can rewrite the page layout.
function parseAnsi(input) {
  const text = String(input);
  const pattern = /\u001b\[([0-9;]*)m|\u001b\[[0-?]*[ -\/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b[@-_]/g;
  const segments = [];
  let fg = -1;
  let bold = false;
  let position = 0;
  let match;
  while ((match = pattern.exec(text)) !== null) {
    pushSegment(segments, text.slice(position, match.index), fg, bold);
    if (match[1] !== undefined) {
      const codes = match[1] === "" ? ["0"] : match[1].split(";");
      for (const raw of codes) {
        const code = Number(raw) || 0;
        if (code === 0) { fg = -1; bold = false; }
        else if (code === 1) bold = true;
        else if (code === 22) bold = false;
        else if (code >= 30 && code <= 37) fg = code - 30;
        else if (code >= 90 && code <= 97) fg = code - 90 + 8;
        else if (code === 39) fg = -1;
      }
    }
    position = pattern.lastIndex;
  }
  pushSegment(segments, text.slice(position), fg, bold);
  return segments;
}

function pushSegment(segments, raw, fg, bold) {
  const clean = raw.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "");
  if (clean === "") return;
  const classes = [];
  if (fg >= 0) classes.push("ansi-fg" + fg);
  if (bold) classes.push("ansi-bold");
  segments.push({ text: clean, cls: classes.join(" ") });
}

// Applies one long-poll reply to the log. state = { next, lines }, and next is the first seq not yet held.
// Replayed events (seq < next) are dropped, so a lost-and-retried reply adds nothing twice. Anything that would make a
// line missing (a seq gap, or a cursor that disagrees with the events) is refused and leaves state untouched: the caller
// asks again from state.next instead of drawing a log with a hole in it.
function applyEvents(state, reply) {
  let expected = state.next;
  const fresh = [];
  for (const event of reply.events) {
    if (event.seq < state.next) continue;
    if (event.seq !== expected) return { ok: false, reason: "expected seq " + expected + ", got " + event.seq };
    fresh.push(event);
    expected += 1;
  }
  // A cursor ahead of the lines it sent means lines are missing. A cursor behind the held lines is a stale reply that
  // added nothing, which is harmless.
  const stale = fresh.length === 0 && reply.next < expected;
  if (reply.next !== expected && !stale) return { ok: false, reason: "cursor " + reply.next + " after seq " + (expected - 1) };
  for (const event of fresh) state.lines.push(event);
  state.next = expected;
  return { ok: true, done: reply.done === true, added: fresh.length };
}

// Rows to build for a fixed-height list: the visible ones plus overscan. Always 0 <= start <= end <= total.
function visibleRange(total, scrollTop, viewportPx, rowPx, overscan) {
  const first = Math.floor(Math.max(0, scrollTop) / rowPx);
  const count = Math.ceil(Math.max(0, viewportPx) / rowPx);
  const start = Math.max(0, Math.min(total, first - overscan));
  const end = Math.max(start, Math.min(total, first + count + overscan));
  return { start: start, end: end };
}

// Jobs in dependency order: a job after everything it needs, original order among equals. A cycle or an unknown need
// never hangs the page; it just gets depth from the edges that exist.
function orderJobs(jobs) {
  const byJob = new Map();
  for (const job of jobs) {
    if (!byJob.has(job.job)) byJob.set(job.job, []);
    byJob.get(job.job).push(job);
  }
  const depthOf = new Map();
  const visiting = new Set();
  const depth = (id) => {
    if (depthOf.has(id)) return depthOf.get(id);
    if (visiting.has(id)) return 0;
    visiting.add(id);
    let d = 0;
    for (const job of byJob.get(id) || []) {
      for (const need of job.needs) d = Math.max(d, depth(need) + 1);
    }
    visiting.delete(id);
    depthOf.set(id, d);
    return d;
  };
  return jobs
    .map((job, index) => ({ job: job, depth: depth(job.job), index: index }))
    .sort((a, b) => a.depth - b.depth || a.index - b.index)
    .map((entry) => ({ job: entry.job, depth: entry.depth }));
}

const STATUS_VIEW = {
  queued: ["○", "Queued"],
  waiting: ["⏸", "Waiting"],
  running: ["●", "Running"],
  success: ["✓", "Success"],
  failure: ["✕", "Failed"],
  cancelled: ["⊘", "Cancelled"],
  rejected: ["✕", "Rejected"],
  blocked: ["○", "Blocked"],
  approval: ["⏸", "Needs approval"],
  lock: ["⏸", "Waiting for lock"],
  lookup: ["◌", "Checking reuse"],
  starting: ["◐", "Starting"],
  unknown: ["?", "Unknown: needs a person"],
  skipped: ["–", "Skipped"],
};

function statusView(status) {
  const known = Object.prototype.hasOwnProperty.call(STATUS_VIEW, status);
  return known ? { icon: STATUS_VIEW[status][0], label: STATUS_VIEW[status][1] } : { icon: "?", label: String(status) };
}

function isTerminal(status) {
  return TERMINAL_STATUSES.indexOf(status) >= 0;
}

function formatDuration(ms) {
  if (typeof ms !== "number" || !isFinite(ms) || ms < 0) return "";
  if (ms < 1000) return Math.round(ms) + " ms";
  const seconds = ms / 1000;
  if (seconds < 60) return seconds.toFixed(seconds < 10 ? 1 : 0) + " s";
  const minutes = Math.floor(seconds / 60);
  const rest = Math.round(seconds % 60);
  if (minutes < 60) return minutes + " m " + String(rest).padStart(2, "0") + " s";
  return Math.floor(minutes / 60) + " h " + String(minutes % 60).padStart(2, "0") + " m";
}

function formatBytes(bytes) {
  if (typeof bytes !== "number" || !isFinite(bytes) || bytes < 0) return "";
  if (bytes < 1024) return bytes + " B";
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + " KB";
  if (bytes < 1024 * 1024 * 1024) return (bytes / 1048576).toFixed(1) + " MB";
  return (bytes / 1073741824).toFixed(2) + " GB";
}

function percent(part, whole) {
  return whole > 0 ? Math.round((100 * part) / whole) + "%" : "no data";
}

function formatUsd(usd) {
  if (typeof usd !== "number" || !isFinite(usd) || usd < 0) return "";
  if (usd === 0) return "$0.00";
  if (usd < 0.01) return "$" + usd.toFixed(4);
  return "$" + usd.toFixed(2);
}
`
