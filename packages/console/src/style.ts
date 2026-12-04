/** Plain, quiet styles. One accent, system font, light and dark, 400 px wide without horizontal page scroll. */
export const consoleStyle = String.raw`
:root {
  color-scheme: light dark;
  --bg: #fbfbfa; --panel: #ffffff; --fg: #1d1d1b; --muted: #62615a; --line: #dcdbd5;
  --accent: #2f5fd0; --accent-fg: #ffffff; --code: #f4f3ef; --focus: #2f5fd0;
  --ok: #17663a; --bad: #a1291c; --warn: #7a5200;
  font: 15px/1.45 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #161614; --panel: #1d1d1b; --fg: #ecebe6; --muted: #a3a29a; --line: #3a3935;
    --accent: #7ea6ff; --accent-fg: #101018; --code: #10100e; --focus: #9bbcff;
    --ok: #63d18d; --bad: #ff8a7a; --warn: #f0c060;
  }
}
* { box-sizing: border-box; }
body { margin: 0; background: var(--bg); color: var(--fg); }
a { color: var(--accent); }
:focus-visible { outline: 2px solid var(--focus); outline-offset: 2px; }
h1 { font-size: 1.35rem; margin: 0.2rem 0 0.6rem; overflow-wrap: anywhere; }
h2 { font-size: 1rem; margin: 0.8rem 0 0.4rem; }
p { margin: 0.3rem 0; }
.muted { color: var(--muted); }
header.top { display: flex; flex-wrap: wrap; align-items: center; gap: 0.75rem 1.25rem; padding: 0.6rem 1rem; border-bottom: 1px solid var(--line); background: var(--panel); }
header.top .brand { font-weight: 650; color: var(--fg); text-decoration: none; }
header.top nav { display: flex; gap: 0.9rem; }
header.top nav a { color: var(--fg); text-decoration: none; padding: 0.1rem 0; border-bottom: 2px solid transparent; }
header.top nav a[aria-current="page"] { border-bottom-color: var(--accent); }
header.top #signout { margin-left: auto; }
main { max-width: 72rem; margin: 0 auto; padding: 1rem; }
button, input, select {
  font: inherit; color: var(--fg); background: var(--panel); border: 1px solid var(--line); border-radius: 6px;
  padding: 0.35rem 0.7rem; min-height: 2.1rem;
}
button { cursor: pointer; }
button:hover { border-color: var(--accent); }
button[aria-pressed="true"], button[aria-current="true"] { border-color: var(--accent); box-shadow: inset 0 0 0 1px var(--accent); }
button:disabled { opacity: 0.55; cursor: default; }
input { min-width: 0; flex: 1 1 12rem; }
label { display: block; margin: 0.4rem 0 0.2rem; font-weight: 600; }
form.filter { display: flex; flex-wrap: wrap; gap: 0.5rem; align-items: center; }
form.filter label { margin: 0; }
form.panel { max-width: 28rem; display: grid; gap: 0.4rem; background: var(--panel); border: 1px solid var(--line); border-radius: 8px; padding: 1rem; }
form.panel button { justify-self: start; margin-top: 0.4rem; }
ol, ul { padding-left: 0; list-style: none; margin: 0; }
.runs { display: grid; gap: 0.4rem; margin: 0.8rem 0; }
.run-row { display: grid; grid-template-columns: auto 1fr; gap: 0.15rem 0.75rem; padding: 0.6rem 0.75rem; border: 1px solid var(--line); border-radius: 8px; background: var(--panel); text-decoration: none; color: var(--fg); }
.run-row .muted { grid-column: 2; font-size: 0.85rem; overflow-wrap: anywhere; }
.run-row .run-title { overflow-wrap: anywhere; }
.status { display: inline-flex; align-items: center; gap: 0.35rem; white-space: nowrap; font-weight: 550; }
.status .icon { display: inline-block; width: 1.1em; text-align: center; }
.status-success .icon { color: var(--ok); }
.status-failure .icon, .status-rejected .icon { color: var(--bad); }
.status-unknown .icon, .status-approval .icon, .status-waiting .icon { color: var(--warn); }
.run-meta { display: flex; flex-wrap: wrap; gap: 0.2rem 0.75rem; align-items: baseline; }
.actions { display: flex; flex-wrap: wrap; gap: 0.4rem; margin: 0.5rem 0; }
.problems { margin: 0.4rem 0 0.8rem; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 0.85rem; overflow-wrap: anywhere; }
.cols { display: grid; gap: 1rem; grid-template-columns: minmax(0, 1fr); }
@media (min-width: 62rem) { .cols { grid-template-columns: minmax(0, 22rem) minmax(0, 1fr); align-items: start; } }
.jobs { display: grid; gap: 0.4rem; }
.job { border: 1px solid var(--line); border-radius: 8px; background: var(--panel); padding: 0.5rem 0.6rem; }
.job.depth-1 { margin-left: 0.75rem; }
.job.depth-2 { margin-left: 1.5rem; }
.job.depth-3 { margin-left: 2.25rem; }
.job.depth-4, .job.depth-5, .job.depth-6 { margin-left: 3rem; }
.job-main { display: grid; grid-template-columns: auto 1fr; gap: 0.1rem 0.6rem; width: 100%; text-align: left; border: 0; padding: 0.1rem; background: transparent; min-height: 0; }
.job-main .muted { grid-column: 2; font-size: 0.85rem; }
.job-main .badge { grid-column: 2; justify-self: start; }
.job .actions { margin-top: 0.3rem; }
.job p { font-size: 0.85rem; }
.badge { font-size: 0.8rem; border: 1px solid var(--accent); color: var(--accent); border-radius: 999px; padding: 0 0.5rem; }
.badge-warn { border-color: var(--warn); color: var(--warn); }
.run-timeline { font-size: 0.85rem; overflow-wrap: anywhere; }
.shell-form { display: flex; flex-wrap: wrap; gap: 0.4rem; margin: 0.4rem 0; align-items: center; }
.shell-out { margin: 0.4rem 0 0; padding: 0.5rem 0.6rem; background: var(--code); border: 1px solid var(--line); border-radius: 6px; font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 0.8rem; white-space: pre-wrap; overflow-wrap: anywhere; max-height: 16rem; overflow: auto; }
.steps { display: flex; flex-wrap: wrap; gap: 0.35rem; margin: 0.4rem 0; }
.step { display: inline-flex; gap: 0.4rem; align-items: center; font-size: 0.85rem; min-height: 1.8rem; padding: 0.15rem 0.5rem; }
.log-head { display: flex; flex-wrap: wrap; gap: 0.5rem; align-items: center; }
.log-head h2 { margin-right: auto; }
.log { height: min(60vh, 34rem); overflow: auto; background: var(--code); border: 1px solid var(--line); border-radius: 8px; font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 0.82rem; }
.log-row { height: 20px; line-height: 20px; white-space: pre; padding: 0 0.6rem 0 0; display: flex; }
.log-row .ln { display: inline-block; min-width: 4.5rem; padding: 0 0.6rem; text-align: right; color: var(--muted); user-select: none; flex: none; }
.log-row .step-tag { color: var(--muted); max-width: 9rem; overflow: hidden; text-overflow: ellipsis; flex: none; margin-right: 0.8rem; }
.log-row.fd-err { color: var(--bad); }
.log-row.fd-note { color: var(--muted); font-style: italic; }
.log-row.hit { background: color-mix(in srgb, var(--accent) 22%, transparent); }
.ansi-bold { font-weight: 700; }
.ansi-fg0, .ansi-fg8 { color: #6b6b66; }
.ansi-fg1, .ansi-fg9 { color: #c4372b; }
.ansi-fg2, .ansi-fg10 { color: #1f8a46; }
.ansi-fg3, .ansi-fg11 { color: #9a6b00; }
.ansi-fg4, .ansi-fg12 { color: #2f5fd0; }
.ansi-fg5, .ansi-fg13 { color: #9c3fb0; }
.ansi-fg6, .ansi-fg14 { color: #00818a; }
.ansi-fg7, .ansi-fg15 { color: var(--fg); }
@media (prefers-color-scheme: dark) {
  .ansi-fg1, .ansi-fg9 { color: #ff8a7a; }
  .ansi-fg2, .ansi-fg10 { color: #63d18d; }
  .ansi-fg3, .ansi-fg11 { color: #f0c060; }
  .ansi-fg4, .ansi-fg12 { color: #9bbcff; }
  .ansi-fg5, .ansi-fg13 { color: #d7a0ff; }
  .ansi-fg6, .ansi-fg14 { color: #6fd6dc; }
}
.stats { display: grid; grid-template-columns: repeat(auto-fit, minmax(10rem, 1fr)); gap: 0.5rem; margin: 0.8rem 0; }
.stats div { background: var(--panel); border: 1px solid var(--line); border-radius: 8px; padding: 0.5rem 0.7rem; }
.stats dt { color: var(--muted); font-size: 0.85rem; }
.stats dd { margin: 0; font-weight: 600; overflow-wrap: anywhere; }
.table-wrap { overflow-x: auto; }
table { border-collapse: collapse; width: 100%; font-size: 0.9rem; }
th, td { text-align: left; padding: 0.4rem 0.5rem; border-bottom: 1px solid var(--line); vertical-align: top; }
th { color: var(--muted); font-weight: 600; }
[hidden], #notice:empty { display: none !important; }
`
