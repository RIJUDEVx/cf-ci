/**
 * DOM code of the console page. Every value from the API reaches the page through textContent or a
 * fixed attribute (href built from an encoded id, type, aria-*). There is no innerHTML, no eval and no
 * inline style attribute; the test suite checks that statically.
 */
export const appScript = String.raw`
const TOKEN_KEY = "cf-ci-token";
const LOG_OVERSCAN = 25;
const main = document.getElementById("main");
const notice = document.getElementById("notice");
const signout = document.getElementById("signout");
let token = sessionStorage.getItem(TOKEN_KEY) || "";
let viewAbort = null;
let page = null;

class Failure extends Error {
  constructor(message, status, signIn) {
    super(message);
    this.status = status;
    this.signIn = signIn;
  }
}

function el(tag, props, children) {
  const node = document.createElement(tag);
  for (const key of Object.keys(props || {})) {
    const value = props[key];
    if (value === undefined || value === null || value === false) continue;
    if (key === "text") node.textContent = String(value);
    else if (key === "className") node.className = String(value);
    else if (key === "onClick") node.addEventListener("click", value);
    else node.setAttribute(key, value === true ? "" : String(value));
  }
  for (const child of children || []) {
    if (child === undefined || child === null || child === false) continue;
    node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return node;
}

function statusNode(status) {
  const view = statusView(status);
  return el("span", { className: "status status-" + status }, [
    el("span", { className: "icon", "aria-hidden": "true", text: view.icon }),
    el("span", { text: view.label }),
  ]);
}

function say(message) {
  notice.textContent = message;
}

function clock(ms) {
  return ms ? new Date(ms).toLocaleString() : "";
}

function sleep(ms, signal) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true });
  });
}

async function api(path, options) {
  const opts = options || {};
  const headers = { Accept: "application/json" };
  if (token) headers.Authorization = "Bearer " + token;
  if (opts.body !== undefined) headers["Content-Type"] = "application/json";
  const response = await fetch(path, {
    method: opts.method || "GET",
    headers: headers,
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    signal: opts.signal,
    cache: "no-store",
  });
  if (response.status === 401) {
    forgetToken();
    throw new Failure("The token was refused. Sign in again.", 401, true);
  }
  let body = null;
  try { body = await response.json(); } catch (error) { body = null; }
  if (!response.ok) {
    const message = body && body.error && typeof body.error.message === "string" ? body.error.message : "HTTP " + response.status;
    throw new Failure(message, response.status, false);
  }
  return body;
}

function forgetToken() {
  token = "";
  sessionStorage.removeItem(TOKEN_KEY);
  signout.hidden = true;
}

function setNav(view) {
  for (const link of document.querySelectorAll("nav a")) {
    const active = link.getAttribute("data-view") === view;
    if (active) link.setAttribute("aria-current", "page");
    else link.removeAttribute("aria-current");
  }
}

function go() {
  if (viewAbort) viewAbort.abort();
  viewAbort = new AbortController();
  const signal = viewAbort.signal;
  const route = parseRoute(location.hash);
  setNav(route.view);
  signout.hidden = token === "";
  say("");
  const staysOnRun = route.view === "run" && page !== null && page.id === route.id;
  if (!staysOnRun) stopLog();
  const work = !token ? signIn(route) : route.view === "run" ? showRun(route, signal) : route.view === "caches" ? showCaches(route, signal) : showRuns(route, signal);
  work.catch((error) => {
    if (signal.aborted || (error && error.name === "AbortError")) return;
    if (error instanceof Failure && error.signIn) return signIn(route);
    say(error instanceof Failure || error instanceof Error ? error.message : "Unexpected error");
  });
}

function heading(text) {
  const h = el("h1", { tabindex: "-1", text: text });
  return h;
}

function signIn(route) {
  const input = el("input", { id: "token", type: "password", autocomplete: "off", spellcheck: "false", required: true, "aria-describedby": "token-help" });
  const form = el("form", { className: "panel" }, [
    el("h1", { tabindex: "-1", text: "Sign in" }),
    el("label", { for: "token", text: "Operator token" }),
    input,
    el("p", { id: "token-help", className: "muted", text: "Kept for this browser tab only. It is sent as an Authorization header and never in a URL." }),
    el("button", { type: "submit", text: "Sign in" }),
  ]);
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    token = input.value.trim();
    if (token === "") return;
    sessionStorage.setItem(TOKEN_KEY, token);
    go();
  });
  main.replaceChildren(form);
  input.focus();
  return Promise.resolve();
}

async function showRuns(route, signal) {
  const state = { repository: route.repository, runs: [], last: "", exhausted: false };
  const list = el("ol", { className: "runs", "aria-label": "Runs" });
  const more = el("button", { type: "button", text: "Load more" });
  const filter = el("input", { id: "repo", type: "search", value: route.repository, placeholder: "owner/name", autocomplete: "off" });
  const form = el("form", { className: "filter" }, [
    el("label", { for: "repo", text: "Repository" }), filter, el("button", { type: "submit", text: "Filter" }),
  ]);
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    location.hash = routeHash({ view: "runs", repository: filter.value.trim() });
  });
  const count = el("p", { className: "muted", "aria-live": "polite" });
  main.replaceChildren(heading("Runs"), form, count, list, el("p", {}, [more]));
  more.hidden = true;

  const fetchPage = async () => {
    const query = new URLSearchParams();
    if (state.repository) query.set("repository", state.repository);
    if (state.last) query.set("before", state.last);
    query.set("limit", "30");
    const reply = await api("/api/runs?" + query.toString(), { signal: signal });
    for (const run of reply.runs) state.runs.push(run);
    if (reply.runs.length > 0) state.last = reply.runs[reply.runs.length - 1].id;
    state.exhausted = reply.runs.length < 30;
    list.replaceChildren(...state.runs.map(runRow));
    count.textContent = state.runs.length === 0 ? "No runs yet." : state.runs.length + " runs";
    more.hidden = state.exhausted;
  };
  more.addEventListener("click", () => { fetchPage().catch((error) => say(error.message)); });
  await fetchPage();
  main.querySelector("h1").focus();
}

function runRow(run) {
  const meta = [run.repository, run.pipeline, run.event, run.sha.slice(0, 7), run.actor, clock(run.createdAt)].filter(Boolean).join(" · ");
  return el("li", {}, [
    el("a", { className: "run-row", href: "#/run/" + encodeURIComponent(run.id) }, [
      statusNode(run.status),
      el("span", { className: "run-title", text: run.title }),
      el("span", { className: "muted", text: meta }),
    ]),
  ]);
}

async function showRun(route, signal) {
  if (!page || page.id !== route.id) {
    stopLog();
    page = createRunPage(route.id);
  }
  page.route = route;
  page.signal = signal;
  await loadRun();
  main.querySelector("h1").focus();
}

function createRunPage(id) {
  const logBody = el("div", { className: "log", role: "log", tabindex: "0", "aria-label": "Job log" });
  const logTop = el("div");
  const logRows = el("div");
  const logBottom = el("div");
  logBody.append(logTop, logRows, logBottom);
  const follow = el("button", { type: "button", "aria-pressed": "false", text: "Follow" });
  const copy = el("button", { type: "button", text: "Copy link" });
  const logCount = el("span", { className: "muted", "aria-live": "off" });
  const logStatus = el("p", { className: "muted", "aria-live": "polite" });
  const created = {
    id: id, route: null, signal: null, timer: 0, detail: null, log: null, follow: false, raf: 0, pendingLine: 0, markedLine: 0, viewKey: "",
    logBody: logBody, logTop: logTop, logRows: logRows, logBottom: logBottom, logCount: logCount, logStatus: logStatus,
    followButton: follow, shell: null, jobsPane: el("div", { className: "jobs-pane" }), stepsPane: el("div", { className: "steps-pane" }),
    header: el("div"), problems: el("div"), logPane: el("section", { className: "log-pane", "aria-label": "Log" }),
  };
  follow.addEventListener("click", () => {
    created.follow = !created.follow;
    follow.setAttribute("aria-pressed", String(created.follow));
    if (created.follow) logBody.scrollTop = logBody.scrollHeight;
  });
  copy.addEventListener("click", () => {
    navigator.clipboard.writeText(location.href).then(() => say("Link copied."), () => say("Could not copy; the address bar has the link."));
  });
  logBody.addEventListener("scroll", () => scheduleLogDraw(created));
  logBody.addEventListener("click", (event) => {
    const row = event.target.closest ? event.target.closest(".log-row") : null;
    if (!row || !page) return;
    const line = Number(row.getAttribute("data-line"));
    history.replaceState(null, "", routeHash(Object.assign({}, page.route, { line: String(line) })));
    markLine(page, line);
  });
  created.logPane.append(
    el("div", { className: "log-head" }, [el("h2", { text: "Log" }), logCount, follow, copy]),
    el("div", { className: "steps" }, [created.stepsPane]),
    logStatus,
    logBody,
  );
  created.shell = el("section", { className: "run" }, [created.header, created.problems, el("div", { className: "cols" }, [created.jobsPane, created.logPane])]);
  main.replaceChildren(created.shell);
  return created;
}

// One poll chain per page: every load replaces the pending timer, and a load for a left view does nothing.
async function loadRun() {
  const current = page;
  const signal = current.signal;
  clearTimeout(current.timer);
  let detail;
  try {
    detail = await api("/api/runs/" + encodeURIComponent(current.id), { signal: signal });
  } catch (error) {
    if (signal.aborted) return;
    say(error.message);
    current.timer = setTimeout(() => { if (page === current && !signal.aborted) loadRun(); }, 4000);
    return;
  }
  if (page !== current || signal.aborted) return;
  current.detail = detail;
  drawRun(current);
  if (!isTerminal(detail.run.status)) {
    current.timer = setTimeout(() => { if (page === current && !signal.aborted) loadRun(); }, 4000);
  }
}

function drawRun(current) {
  const detail = current.detail;
  const route = current.route;
  const run = detail.run;
  const actions = [];
  if (!isTerminal(run.status)) actions.push(actionButton("Cancel run", "/api/runs/" + enc(run.id) + "/cancel", {}, "Cancel this whole run?"));
  actions.push(actionButton("Re-run failed", "/api/runs/" + enc(run.id) + "/rerun", { only: "failed" }, "Start a new run that repeats only the failed jobs?", true));
  actions.push(actionButton("Re-run all", "/api/runs/" + enc(run.id) + "/rerun", { only: "all" }, "Start a new run of every job?", true));
  current.header.replaceChildren(
    el("h1", { tabindex: "-1", text: run.title }),
    el("p", { className: "run-meta" }, [statusNode(run.status), el("span", { className: "muted", text: " " + [run.repository, run.pipeline, run.event, run.ref, run.sha.slice(0, 7), run.actor].join(" · ") })]),
    el("div", { className: "actions" }, actions),
  );
  current.problems.replaceChildren(...(detail.problems.length === 0 ? [] : [
    el("h2", { text: "Problems in the pipeline file" }),
    el("ul", { className: "problems" }, detail.problems.map((p) => el("li", { text: p.file + ":" + p.line + "  " + p.message }))),
  ]));

  const ordered = orderJobs(detail.jobs);
  const now = Date.now();
  const selected = pickJob(detail.jobs, route);
  const items = ordered.map((entry) => jobItem(entry, now, entry.job === selected, current));
  current.jobsPane.replaceChildren(el("h2", { text: "Jobs" }), items.length === 0 ? el("p", { className: "muted", text: "No jobs yet." }) : el("ol", { className: "jobs", "aria-label": "Jobs in dependency order" }, items));

  if (selected === null) {
    current.stepsPane.replaceChildren();
    current.logStatus.textContent = "Select a job to see its log.";
    stopLog();
    return;
  }
  current.stepsPane.replaceChildren(...selected.steps.map((step) => stepButton(step, route, selected)));
  // A new job, step or line in the address starts a new view: top of the log, or the deep-linked line.
  const viewKey = [selected.job, selected.key, route.step, route.line].join("\u0000");
  if (viewKey !== current.viewKey) {
    current.viewKey = viewKey;
    current.pendingLine = Number(route.line) || 0;
    current.markedLine = current.pendingLine;
    current.logBody.scrollTop = 0;
  }
  if (!selected.attempt) {
    stopLog();
    current.logStatus.textContent = selected.reason ? "No log: " + selected.reason : "No log: this job did not run.";
    current.logBody.hidden = true;
    return;
  }
  current.logBody.hidden = false;
  if (!current.log || current.log.attempt !== selected.attempt) startLog(current, selected);
  scheduleLogDraw(current);
}

function pickJob(jobs, route) {
  if (route.job) {
    const exact = jobs.find((j) => j.job === route.job && j.key === (route.key || ""));
    if (exact) return exact;
  }
  const running = jobs.find((j) => j.attempt && !isTerminal(j.status));
  return running || jobs.find((j) => j.attempt) || jobs[0] || null;
}

function enc(value) {
  return encodeURIComponent(value);
}

function jobDuration(job, now) {
  if (job.startedAt === undefined) return "";
  if (job.finishedAt !== undefined) return formatDuration(job.finishedAt - job.startedAt);
  return "running " + formatDuration(now - job.startedAt);
}

function jobItem(entry, now, selected, current) {
  const job = entry.job;
  const route = { view: "run", id: current.id, job: job.job, key: job.key, step: "", line: "" };
  const parts = [job.name];
  if (job.key) parts.push(job.key);
  const meta = [jobDuration(job, now)];
  if (job.overheadMs !== undefined) meta.push("overhead " + formatDuration(job.overheadMs));
  const children = [
    el("button", { type: "button", className: "job-main", "aria-current": selected ? "true" : false, onClick: () => { location.hash = routeHash(route); } }, [
      statusNode(job.status),
      el("span", { className: "job-name", text: parts.join(" · ") }),
      job.reusedFrom ? el("span", { className: "badge", text: "reused from run " + job.reusedFrom }) : null,
      el("span", { className: "muted", text: meta.filter(Boolean).join(" · ") }),
    ]),
  ];
  if (job.reason) children.push(el("p", { className: "muted", text: job.reason }));
  if (job.needs.length > 0) children.push(el("p", { className: "muted", text: "needs " + job.needs.join(", ") }));
  const actions = [];
  if (job.status === "approval") actions.push(actionButton("Approve " + job.name, "/api/runs/" + enc(current.id) + "/approve", { job: job.job, key: job.key }, "Approve " + job.name + (job.key ? " (" + job.key + ")" : "") + " to run?"));
  if (job.status === "unknown") {
    actions.push(actionButton("Resolve as success", "/api/runs/" + enc(current.id) + "/resolve", { job: job.job, key: job.key, as: "success" }, "Record that " + job.name + " succeeded and release its lock?"));
    actions.push(actionButton("Resolve as failure", "/api/runs/" + enc(current.id) + "/resolve", { job: job.job, key: job.key, as: "failure" }, "Record that " + job.name + " failed and release its lock?"));
  }
  if (!isTerminal(job.status) && job.status !== "skipped" && job.status !== "blocked") {
    actions.push(actionButton("Cancel " + job.name, "/api/runs/" + enc(current.id) + "/cancel", { job: job.job, key: job.key }, "Cancel " + job.name + "?"));
  }
  if (actions.length > 0) children.push(el("div", { className: "actions" }, actions));
  return el("li", { className: "job depth-" + Math.min(entry.depth, 6) }, children);
}

function stepButton(step, route, job) {
  const selected = route.step === step.id;
  const detail = step.exitCode !== undefined ? "exit " + step.exitCode : "";
  return el("button", {
    type: "button", className: "step", "aria-pressed": String(selected),
    onClick: () => { location.hash = routeHash({ view: "run", id: page.id, job: job.job, key: job.key, step: step.id, line: "" }); },
  }, [statusNode(step.status), el("span", { text: step.name }), el("span", { className: "muted", text: detail })]);
}

function actionButton(label, path, body, question, navigate) {
  return el("button", {
    type: "button", text: label,
    onClick: async () => {
      if (!window.confirm(question)) return;
      try {
        const reply = await api(path, { method: "POST", body: body });
        if (navigate && reply && reply.id) {
          location.hash = routeHash({ view: "run", id: reply.id });
          return;
        }
        say(label + ": sent.");
        if (page) loadRun();
      } catch (error) {
        say(label + " failed: " + error.message);
      }
    },
  });
}

function startLog(current, job) {
  const session = { attempt: job.attempt, state: { next: 0, lines: [] }, abort: new AbortController(), filterKey: "", filtered: [], dirty: true };
  current.log = session;
  current.follow = false;
  current.followButton.setAttribute("aria-pressed", "false");
  current.logRows.replaceChildren();
  current.logCount.textContent = "";
  tailLog(current, session).catch((error) => {
    if (session.abort.signal.aborted) return;
    if (error instanceof Failure && error.signIn) go();
    else current.logStatus.textContent = "Log stopped: " + error.message;
  });
}

function stopLog() {
  if (page && page.log) {
    page.log.abort.abort();
    page.log = null;
  }
}

async function tailLog(current, session) {
  const signal = session.abort.signal;
  let refused = 0;
  while (!signal.aborted) {
    let reply;
    try {
      reply = await api("/api/attempts/" + enc(session.attempt) + "/events?from=" + session.state.next + "&wait=25", { signal: signal });
    } catch (error) {
      if (signal.aborted) return;
      if (error instanceof Failure && error.signIn) throw error;
      current.logStatus.textContent = "Connection lost; retrying. " + error.message;
      await sleep(2000, signal);
      continue;
    }
    const result = applyEvents(session.state, reply);
    if (!result.ok) {
      refused += 1;
      current.logStatus.textContent = "Log out of order (" + result.reason + "); asking again.";
      if (refused > 5) throw new Error("the log stream stayed out of order");
      await sleep(1000, signal);
      continue;
    }
    refused = 0;
    if (result.added > 0) {
      session.dirty = true;
      scheduleLogDraw(current);
    }
    if (result.done) {
      current.logStatus.textContent = "Finished. " + session.state.lines.length + " lines.";
      scheduleLogDraw(current);
      return;
    }
    current.logStatus.textContent = "Live. " + session.state.lines.length + " lines.";
  }
}

function filteredLines(current, session) {
  const step = current.route ? current.route.step : "";
  const key = step + "\u0000" + session.state.lines.length;
  if (session.filterKey !== key) {
    session.filtered = step ? session.state.lines.filter((l) => l.step === step) : session.state.lines;
    session.filterKey = key;
  }
  return session.filtered;
}

function scheduleLogDraw(current) {
  if (current.raf) return;
  current.raf = requestAnimationFrame(() => {
    current.raf = 0;
    drawLogWindow(current);
  });
}

function drawLogWindow(current) {
  const session = current.log;
  if (!session || current.logBody.hidden) return;
  const lines = filteredLines(current, session);
  const viewport = current.logBody.clientHeight || 400;
  const range = visibleRange(lines.length, current.logBody.scrollTop, viewport, LOG_ROW_PX, LOG_OVERSCAN);
  current.logTop.style.height = range.start * LOG_ROW_PX + "px";
  current.logBottom.style.height = (lines.length - range.end) * LOG_ROW_PX + "px";
  const rows = [];
  for (let i = range.start; i < range.end; i += 1) rows.push(logRow(current, lines[i], i));
  current.logRows.replaceChildren(...rows);
  current.logCount.textContent = lines.length + " lines";
  if (current.follow) {
    current.logBody.scrollTop = current.logBody.scrollHeight;
  }
  if (current.pendingLine > 0 && lines.length >= current.pendingLine) {
    const target = current.pendingLine - 1;
    current.pendingLine = 0;
    current.logBody.scrollTop = Math.max(0, target * LOG_ROW_PX - viewport / 2);
    markLine(current, target + 1);
  }
}

// The highlighted line is remembered on the page, so rows built later (after a scroll) carry it too.
function markLine(current, line) {
  current.markedLine = line;
  scheduleLogDraw(current);
}

function logRow(current, line, index) {
  if (line.segs === undefined) line.segs = parseAnsi(line.text);
  const classes = ["log-row"];
  if (line.fd === "stderr") classes.push("fd-err");
  if (line.fd === "note") classes.push("fd-note");
  if (index + 1 === current.markedLine) classes.push("hit");
  const children = [el("span", { className: "ln", "aria-hidden": "true", text: String(index + 1) }), el("span", { className: "step-tag", text: line.step })];
  for (const seg of line.segs) children.push(el("span", { className: seg.cls || false, text: seg.text }));
  return el("div", { className: classes.join(" "), "data-line": String(index + 1), role: "listitem" }, children);
}

async function showCaches(route, signal) {
  const filter = el("input", { id: "repo", type: "search", value: route.repository, placeholder: "owner/name", autocomplete: "off" });
  const form = el("form", { className: "filter" }, [el("label", { for: "repo", text: "Repository" }), filter, el("button", { type: "submit", text: "Show" })]);
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    location.hash = routeHash({ view: "caches", repository: filter.value.trim() });
  });
  const summary = el("dl", { className: "stats" });
  const table = el("div", { className: "table-wrap" });
  main.replaceChildren(heading("Caches"), form, summary, table);
  const query = route.repository ? "?repository=" + encodeURIComponent(route.repository) : "";
  const report = await api("/api/caches" + query, { signal: signal });
  const s = report.stats;
  const lookups = s.baseHits + s.baseStale + s.baseMisses;
  const stat = (label, value) => [el("dt", { text: label }), el("dd", { text: value })];
  summary.replaceChildren(
    ...stat("Jobs", String(s.jobs)),
    ...stat("Base hits", percent(s.baseHits, lookups) + " (" + s.baseStale + " stale, " + s.baseMisses + " missed)"),
    ...stat("Reused work", percent(s.reused, s.jobs)),
    ...stat("Median overhead", formatDuration(s.medianOverheadMs)),
  );
  const head = el("tr", {}, ["Name", "Scope", "Status", "Size", "Built", "Last used"].map((t) => el("th", { scope: "col", text: t })));
  const rows = report.bases.map((b) => el("tr", {}, [
    el("td", { text: b.name }),
    el("td", { text: b.scope }),
    el("td", {}, [statusNode(b.status)]),
    el("td", { text: formatBytes(b.sizeBytes) }),
    el("td", { text: b.buildMs === undefined ? "" : formatDuration(b.buildMs) }),
    el("td", { text: clock(b.lastUsedAt) }),
  ]));
  table.replaceChildren(report.bases.length === 0
    ? el("p", { className: "muted", text: "No cache bases yet." })
    : el("table", {}, [el("thead", {}, [head]), el("tbody", {}, rows)]));
  main.querySelector("h1").focus();
}

signout.addEventListener("click", () => {
  stopLog();
  page = null;
  forgetToken();
  go();
});
window.addEventListener("hashchange", go);
if (!location.hash) history.replaceState(null, "", "#/runs");
go();
`
