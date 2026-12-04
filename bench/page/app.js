let color = () => null;

const PLATFORMS = [
  ["x64", "Linux x64"],
  ["arm64", "Linux arm64"],
  ["macos", "macOS"],
];

const HEADLINES = [
  ["ci_job", "Fastest CI job"],
  ["ci_cost", "Cheapest CI job"],
  ["docker_cold", "Fastest Docker build"],
  ["queue", "Shortest queue"],
];

function el(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children.filter((c) => c !== null && c !== undefined));
  return node;
}

const NS = "http://www.w3.org/2000/svg";

function svg(tag, attrs = {}, ...children) {
  const node = document.createElementNS(NS, tag);
  for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value);
  node.append(...children.filter((c) => c !== null && c !== undefined));
  return node;
}

function fmt(value, metric) {
  if (value === null || value === undefined) return "–";
  if (metric.label.startsWith("$")) return `$${value.toFixed(4)}`;
  if (Math.abs(value) >= 100) return Math.round(value).toLocaleString("en-US");
  return value.toFixed(1);
}

function spread(runner, metric) {
  const range = runner.ranges?.[metric.key];
  const median = runner.medians[metric.key];
  if (!range || !median) return null;
  return Math.round(((range[1] - range[0]) / 2 / Math.abs(median)) * 100);
}

function rangeText(runner, metric) {
  const range = runner.ranges?.[metric.key];
  const value = fmt(runner.medians[metric.key], metric);
  return range ? `median ${value} · ${fmt(range[0], metric)} to ${fmt(range[1], metric)} across ${runner.sample_count} samples` : value;
}

function compact(value, metric) {
  if (value !== null && value !== undefined && metric.label.startsWith("$")) return `${(value * 100).toFixed(2)}¢`;
  if (value === null || value === undefined || Math.abs(value) < 10000) return fmt(value, metric);
  return Math.abs(value) < 100000 ? `${(value / 1000).toFixed(1)}k` : `${Math.round(value / 1000)}k`;
}

function unit(metric) {
  const match = metric.label.match(/\(([^)]+)\)$/);
  return match ? ` ${match[1]}` : "";
}

function table(node, headers, rows) {
  node.append(el("thead", {}, el("tr", {}, ...headers.map((h) => (typeof h === "string" ? el("th", { textContent: h }) : h)))));
  node.append(el("tbody", {}, ...rows.map((cells) => (cells instanceof Element ? cells : el("tr", {}, ...cells)))));
}

// Synthetic, so they're shown last and left out of the headlines and the comparison summary.
const HARDWARE = "Hardware tests";

// Table rows for each metric, with a heading row wherever the metric group changes.
function groupedRows(metrics, span, row) {
  return metrics.flatMap((m, i) => [
    ...(i && metrics[i - 1].group === m.group ? [] : [el("tr", { className: "group" }, el("th", { colSpan: span, scope: "colgroup" }, el("span", { textContent: m.group })))]),
    row(m),
  ]);
}

function textCell(text, className = "") {
  return el("td", { className, textContent: text ?? "–" });
}

function truncate(text, max = 30) {
  const cell = el("td", { textContent: text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text });
  if (text.length > max) cell.title = text;
  return cell;
}

function stacked(main, sub, className = "") {
  return el("td", { className }, ...[].concat(main), sub ? el("span", { className: "sub", textContent: sub }) : null);
}

function showOverflow(scroller) {
  const update = () => {
    const more = scroller.scrollWidth - scroller.clientWidth - scroller.scrollLeft > 1;
    scroller.classList.toggle("more", more);
  };
  scroller.addEventListener("scroll", update, { passive: true });
  new ResizeObserver(update).observe(scroller);
  update();
}

function caveat(runner, metric) {
  if (!runner.pricing_caveat || (metric && metric.key !== "ci_cost")) return null;
  const mark = el("sup", { className: "caveat", textContent: "*", title: runner.pricing_caveat });
  mark.setAttribute("aria-label", runner.pricing_caveat);
  return mark;
}

function renderCaveats(runners) {
  const flagged = runners.filter((r) => r.pricing_caveat);
  for (const node of document.querySelectorAll(".pricing-notes")) {
    node.replaceChildren(...(flagged.length ? ["* Extra costs apply. These costs cover compute only and leave out: ",
      ...flagged.flatMap((r, i) => [i ? " " : "", el("strong", { textContent: r.provider_name }), ` ${r.pricing_caveat}`])] : []));
    node.hidden = !flagged.length;
  }
}

function swatch(runner) {
  return el("span", { className: "swatch", style: `background:${color(runner.provider)}` });
}

// A runner the page is about: listed first and highlighted everywhere it appears.
function featured(runner) {
  return runner.featured === true;
}

function badge(runner) {
  return featured(runner) ? el("span", { className: "ours", textContent: "ours" }) : null;
}

function mark(node, runner) {
  if (featured(runner)) node.classList.add("featured");
  return node;
}

function hint(metric) {
  const text = metric.higher_is_better ? "higher is better" : "lower is better";
  const node = el("span", { className: "hint", title: text, textContent: metric.higher_is_better ? "↑" : "↓" });
  node.setAttribute("aria-label", text);
  return node;
}

function ranked(runners, metric) {
  return runners
    .filter((r) => r.medians[metric.key] !== null)
    .sort((a, b) => (b.medians[metric.key] - a.medians[metric.key]) * (metric.higher_is_better ? 1 : -1));
}

// Costs that leave out a plan or other fees are shown, but can't be the cheapest.
function eligible(runner, metric) {
  return !(metric.key === "ci_cost" && runner.pricing_caveat);
}

// The lowest value overall when it belongs to a runner with extra costs, so it can be flagged rather than ranked.
function lowestWithFees(runners, metric) {
  const first = ranked(runners, metric)[0];
  return first && !eligible(first, metric) ? first : null;
}

function best(runners, metric) {
  const order = ranked(runners, metric);
  const top = order.find((r) => eligible(r, metric));
  return order.length > 1 && top ? top.medians[metric.key] : null;
}

function feesLine(runners, metric) {
  const r = lowestWithFees(runners, metric);
  if (!r) return null;
  return el("div", { className: "who fees", title: r.pricing_caveat },
    `${r.provider_name} is ${fmt(r.medians[metric.key], metric)} + fees`);
}

function renderStats(data) {
  const container = document.getElementById("stats");
  for (const [key, label] of HEADLINES) {
    const metric = data.metrics.find((m) => m.key === key);
    const winner = metric && ranked(data.runners, metric).find((r) => eligible(r, metric));
    if (!winner) continue;
    const winners = ranked(data.runners, metric).filter((r) => eligible(r, metric) && r.medians[key] === winner.medians[key]);
    container.append(el("div", { className: "stat" },
      el("div", { className: "label", textContent: label }),
      el("div", { className: "value" }, fmt(winner.medians[key], metric), ...winners.map((r) => caveat(r, metric)),
        el("span", { className: "unit", textContent: metric.label.startsWith("$") ? "" : unit(metric) })),
      el("div", { className: "who" }, ...winners.flatMap((r, i) => [i ? ", " : "", swatch(r), r.provider_name, badge(r)])),
      feesLine(data.runners, metric)));
  }
}

// How a value compares with the best in its row: 1 is the best, 0.5 half as good.
function ratioToBest(value, bestValue, metric) {
  if (value === null || bestValue === null) return null;
  if (metric.higher_is_better) return bestValue > 0 ? value / bestValue : null;
  return value > 0 ? Math.min(bestValue / value, 1) : 1;
}

// How many times better a value is than a baseline's: above 1 is better, whichever way the metric points.
function relative(value, base, metric) {
  if (value === null || value === undefined || base === null || base === undefined) return null;
  if (metric.higher_is_better) return base > 0 ? value / base : null;
  return value > 0 ? base / value : null;
}

function times(ratio) {
  if (ratio >= 9.95) return `${Math.round(ratio)}×`;
  return `${ratio >= 0.095 ? ratio.toFixed(1) : ratio.toFixed(2)}×`;
}

// "2.1× faster than GitHub", in the metric's own terms. Within 5% counts as the same.
function comparison(ratio, metric, other) {
  if (Math.abs(Math.log(ratio)) < Math.log(1.05)) return other ? `about the same as ${other}` : "about the same";
  const [up, down] = metric.key === "ci_cost" ? ["cheaper", "more expensive"] : unit(metric) === " s" ? ["faster", "slower"] : ["better", "worse"];
  const text = ratio > 1 ? `${times(ratio)} ${up}` : `${times(1 / ratio)} ${down}`;
  return other ? `${text} than ${other}` : text;
}

// Green at the best, amber at half as good, red at a quarter or worse.
function heatHue(ratio) {
  const t = Math.min(Math.max(1 + Math.log2(ratio) / 2, 0), 1);
  return Math.round(10 + t * 120);
}

// Against GitHub: amber at the same, green at 4× better or more, red at 4× worse or more.
function vsHue(ratio) {
  const t = Math.min(Math.max(0.5 + Math.log2(ratio) / 4, 0), 1);
  return Math.round(10 + t * 120);
}

function renderTables(data) {
  const { runners, metrics } = data;
  const bests = Object.fromEntries(metrics.map((m) => [m.key, best(runners, m)]));
  const withFees = Object.fromEntries(metrics.map((m) => [m.key, lowestWithFees(runners, m)]));
  const baseline = runners.find((r) => r.provider === "github") ?? null;
  document.getElementById("vs-control").hidden = !baseline;
  document.getElementById("vs-legend").textContent = baseline ? `Multiples of ${baseline.label} · above 1× is better` : "";
  document.getElementById("benchmarks-caption").textContent =
    `${runners.length} runners · ${metrics.length} metrics · median of ${Math.max(...runners.map((r) => r.sample_count))} runs · benchmark v${data.benchmark_versions.join(", ")}`;
  const benchmarks = document.getElementById("benchmarks");
  table(
    benchmarks,
    [
      el("th", { className: "corner" }, el("button", { className: "sort", type: "button", title: "Restore the default order", textContent: "Metric" })),
      ...runners.map((r, i) => {
        const th = mark(el("th", { className: "provider", title: r.label, style: `--provider:${color(r.provider)}` }, el("span", { textContent: r.provider_name })), r);
        th.dataset.col = r.label;
        th.dataset.index = i;
        return th;
      }),
    ],
    groupedRows(metrics, runners.length + 1, (m) => {
      const label = el(
        "td",
        {},
        el("button", { className: "sort", type: "button", title: `Sort runners by ${m.label}`, textContent: m.label.replace(/^\$ per (.*)/, "Cost per $1") }),
        hint(m),
        el("span", { className: "sort-order" }),
      );
      label.dataset.row = m.key;
      label.dataset.higher = m.higher_is_better ? "1" : "";
      return [
        label,
        ...runners.map((r) => {
          const value = r.medians[m.key];
          const isBest = value !== null && value === bests[m.key] && eligible(r, m);
          const className = isBest ? "num best" : withFees[m.key] === r ? "num lowest-fees" : eligible(r, m) ? "num" : "num caveated";
          const vsBase = baseline && r !== baseline ? relative(value, baseline.medians[m.key], m) : null;
          const cell = el("td", { className },
            el("span", { className: "raw-value", textContent: compact(value, m) }),
            el("span", { className: "vs-value", textContent: r === baseline && value !== null ? "1×" : vsBase === null ? "–" : times(vsBase) }));
          if (value !== null) cell.append(caveat(r, m) ?? "");
          cell.title = rangeText(r, m);
          if (vsBase !== null) cell.title += ` · ${comparison(vsBase, m, "GitHub")}`;
          if (vsBase !== null && eligible(r, m)) cell.style.setProperty("--vsheat", vsHue(vsBase));
          const ratio = eligible(r, m) ? ratioToBest(value, bests[m.key], m) : null;
          if (ratio !== null) {
            cell.style.setProperty("--heat", heatHue(ratio));
            cell.title += ` · ${Math.round(ratio * 100)}% of the best`;
          }
          cell.dataset.row = m.key;
          cell.dataset.col = r.label;
          cell.dataset.value = value ?? "";
          return mark(cell, r);
        }),
      ];
    }),
  );

  document.getElementById("runners-caption").textContent = `${runners.length} runners · as reported by each machine`;
  const runnersTable = document.getElementById("runners");
  const headers = ["Provider", "CPU", "vCPU · RAM · Disk", "Price", "Compliance", "Location"];
  table(
    runnersTable,
    headers,
    runners.map((r) => [
      stacked([swatch(r), r.provider_name, badge(r) ?? ""], r.label, "provider"),
      truncate([...new Set(r.cpu_models.map(cpuName))].join(", "), 26),
      textCell([r.vcpus, r.memory_gib && `${r.memory_gib} GiB`, r.disk_gb && `${r.disk_gb} GB`].filter(Boolean).join(" · ") || null),
      stacked([r.price_per_minute === null ? "–" : `$${r.price_per_minute}/min`, caveat(r) ?? ""], r.billing),
      complianceCell(data.compliance?.[r.provider]),
      stacked(r.location ?? "–", r.network?.replace(/^AS\d+\s+/, "")),
    ]),
  );
  // Labels and a single content box per cell, for the card layout on narrow screens.
  [...runnersTable.tBodies[0].rows].forEach((tr, i) => mark(tr, runners[i]));
  for (const tr of runnersTable.tBodies[0].rows) {
    [...tr.cells].forEach((td, i) => {
      td.dataset.label = headers[i];
      if (i) td.replaceChildren(el("span", {}, ...td.childNodes));
    });
  }
}

function complianceParts(entry) {
  if (!entry) return [];
  const soc2 = entry.soc2 === "In progress" ? "SOC 2 in progress" : entry.soc2 && `SOC 2 ${entry.soc2}`;
  return [soc2, entry.iso27001 === true && "ISO 27001"].filter(Boolean);
}

// "Intel(R) Xeon(R) Platinum 8375C CPU @ 2.90GHz" -> "Intel Xeon Platinum 8375C"
function cpuName(model) {
  return model.replace(/\((R|TM)\)/g, "").replace(/ CPU @.*$/, "").replace(/ \d+-Core Processor$| Processor$/, "").replace(/\s+/g, " ").trim();
}

function complianceCell(entry) {
  const parts = complianceParts(entry);
  if (!parts.length) return el("td", { className: "muted", textContent: "–", title: entry?.note ?? "No claim found on the provider's site" });
  const link = el("a", { href: entry.source, title: entry.note ?? "As stated by the provider" },
    ...parts.flatMap((part, i) => (i ? [el("br"), part] : [part])));
  return el("td", { className: entry.soc2 === "In progress" ? "muted" : "" }, link);
}

function enableHighlighting(node) {
  const rows = new Set();
  const cols = new Set();
  const cells = new Set();
  const toggle = (set, key) => (set.has(key) ? set.delete(key) : set.add(key));

  const update = () => {
    const litRows = new Set(rows);
    const litCols = new Set(cols);
    for (const key of cells) {
      const [row, col] = key.split("|");
      litRows.add(row);
      litCols.add(col);
    }
    node.classList.toggle("spotlight", rows.size + cols.size + cells.size > 0);
    for (const cell of node.querySelectorAll("[data-row], [data-col]")) {
      const { row, col } = cell.dataset;
      if (row && col) {
        cell.classList.toggle("hl", rows.has(row) || cols.has(col) || cells.has(`${row}|${col}`));
      } else if (row) {
        cell.classList.toggle("lit", litRows.has(row) || cols.size > 0);
      } else {
        cell.classList.toggle("lit", litCols.has(col) || rows.size > 0);
      }
    }
  };

  const shift = (e) => node.classList.toggle("shift-held", e.shiftKey);
  document.addEventListener("keydown", shift);
  document.addEventListener("keyup", shift);
  window.addEventListener("blur", () => node.classList.remove("shift-held"));
  node.addEventListener("mousedown", (e) => {
    if (e.shiftKey) e.preventDefault();
  });
  node.addEventListener("click", (e) => {
    const cell = e.shiftKey && e.target.closest("[data-row], [data-col]");
    if (!cell) return;
    getSelection().removeAllRanges();
    const { row, col } = cell.dataset;
    if (row && col) toggle(cells, `${row}|${col}`);
    else if (row) toggle(rows, row);
    else toggle(cols, col);
    update();
  });
  const reset = () => {
    rows.clear();
    cols.clear();
    cells.clear();
    update();
  };
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") reset();
  });
  return reset;
}

// Reorders the runner columns by one metric row, best first or worst first. Runners without a value go last.
function enableSorting(node) {
  let sort = null;

  const apply = () => {
    const headers = [...node.querySelectorAll("thead th[data-col]")];
    const original = headers.sort((a, b) => a.dataset.index - b.dataset.index).map((th) => th.dataset.col);
    const label = sort && node.querySelector(`tbody td[data-row="${sort.row}"]:not([data-col])`);
    let order = original;
    if (label) {
      const values = new Map(
        [...node.querySelectorAll(`td[data-row="${sort.row}"][data-col]`)].map((c) => [c.dataset.col, c.dataset.value === "" ? null : Number(c.dataset.value)]),
      );
      const sign = (label.dataset.higher === "1") === sort.bestFirst ? -1 : 1;
      order = [...original].sort((a, b) => {
        const x = values.get(a);
        const y = values.get(b);
        if (x === null || y === null) return (x === null) - (y === null);
        return sign * (x - y);
      });
    }
    for (const tr of node.querySelectorAll("tr")) {
      const cells = new Map([...tr.querySelectorAll("[data-col]")].map((c) => [c.dataset.col, c]));
      if (cells.size) tr.append(...order.map((col) => cells.get(col)));
    }
    for (const td of node.querySelectorAll("tbody td[data-row]:not([data-col])")) {
      td.classList.toggle("sorted", td === label);
      td.querySelector(".sort-order").textContent = td === label ? (sort.bestFirst ? "best first" : "worst first") : "";
    }
  };

  node.addEventListener("click", (e) => {
    const button = !e.shiftKey && e.target.closest("button.sort");
    if (!button) return;
    const row = button.closest("td")?.dataset.row;
    sort = !row ? null : sort?.row === row ? { row, bestFirst: !sort.bestFirst } : { row, bestFirst: true };
    apply();
  });
  return apply;
}

const DEFAULT_PICKS = ["ci_job", "ci_cost", "download"];
let picks = (new URLSearchParams(location.search).get("pick") ?? localStorage.getItem("picks") ?? DEFAULT_PICKS.join(","))
  .split(",")
  .filter(Boolean);

function savePicks() {
  localStorage.setItem("picks", picks.join(","));
  const url = new URL(location.href);
  url.searchParams.set("pick", picks.join(","));
  history.replaceState(null, "", url);
}

// Ranks runners by the average of their share of the best value on each picked metric.
function renderCustom(data) {
  const node = document.getElementById("custom");
  const available = data.metrics.filter((m) => best(data.runners, m) !== null);
  const chosen = available.filter((m) => picks.includes(m.key));
  const chips = el("div", { className: "picks" }, ...available.map((m) => {
    const chip = el("button", { type: "button", className: "pick", textContent: m.label });
    chip.setAttribute("aria-pressed", chosen.includes(m));
    chip.addEventListener("click", () => {
      picks = picks.includes(m.key) ? picks.filter((k) => k !== m.key) : [...picks, m.key];
      savePicks();
      renderCustom(data);
    });
    return chip;
  }));
  node.replaceChildren(
    el("h3", {}, "Leaderboard"),
    el("p", { className: "caption", textContent: "Pick the metrics that matter to you. Each runner scores the average of how close it gets to the best on each one, so 100 means best on all of them." }),
    chips,
  );
  if (!chosen.length) {
    node.append(el("p", { className: "caption", textContent: "Pick at least one metric." }));
    return;
  }

  const scored = [];
  const unranked = [];
  for (const r of data.runners) {
    const parts = chosen.map((m) => [m, ratioToBest(r.medians[m.key], best(data.runners, m), m)]);
    if (parts.some(([, ratio]) => ratio === null)) unranked.push(r);
    else scored.push({ r, parts, score: parts.reduce((sum, [, ratio]) => sum + Math.min(ratio, 1), 0) / parts.length });
  }
  scored.sort((a, b) => b.score - a.score);
  const winner = scored.find(({ r }) => chosen.every((m) => eligible(r, m)));
  node.style.setProperty("--picked", chosen.length);
  node.append(el("div", { className: "row head" },
    el("span", { className: "name" }), el("span", { className: "bar-head" }), el("span", { className: "val", textContent: "Score" }),
    ...chosen.map((m) => el("span", { className: "raw" }, m.label, hint(m)))));
  node.append(...scored.map((entry) => {
    const { r, parts, score } = entry;
    const fill = el("div", { className: "fill" });
    fill.style.width = `${score * 100}%`;
    fill.style.background = color(r.provider);
    const breakdown = parts.map(([m, ratio]) => `${m.label}: ${fmt(r.medians[m.key], m)}, ${Math.round(Math.min(ratio, 1) * 100)}% of the best`);
    const marks = chosen.map((m) => caveat(r, m)).filter(Boolean);
    const rowClass = marks.length ? "row caveated" : entry === winner ? "row best" : "row";
    return mark(el("div", { className: rowClass, title: [r.label, ...breakdown].join("\n") },
      el("span", { className: "name" }, swatch(r), r.provider_name, badge(r)),
      el("div", { className: "track" }, fill),
      el("span", { className: "val" }, String(Math.round(score * 100)), ...marks),
      ...chosen.map((m) => {
        const value = r.medians[m.key];
        const className = !eligible(r, m) ? "raw caveated" : value === best(data.runners, m) ? "raw top" : "raw";
        return el("span", { className }, fmt(value, m), caveat(r, m) ?? "");
      })), r);
  }));
  if (unranked.length) {
    node.append(el("p", { className: "caption unranked", textContent: `Not ranked, missing a picked metric: ${unranked.map((r) => r.provider_name).join(", ")}` }));
  }
}

function renderBoards(data) {
  const container = document.getElementById("boards");
  let group = null;
  for (const metric of data.metrics) {
    const order = ranked(data.runners, metric);
    if (!order.length) continue;
    if (metric.group !== group) {
      group = metric.group;
      container.append(el("h3", { className: "group-title", textContent: group }));
    }
    const max = Math.max(...order.map((r) => r.ranges?.[metric.key]?.[1] ?? r.medians[metric.key]));
    const top = best(data.runners, metric);
    container.append(el("div", { className: "board" },
      el("h3", {}, metric.label, hint(metric)),
      ...order.map((r) => {
        const value = r.medians[metric.key];
        const fill = el("div", { className: "fill" });
        fill.style.width = `${max > 0 ? (value / max) * 100 : 0}%`;
        fill.style.background = color(r.provider);
        const track = el("div", { className: "track" }, fill);
        const range = r.ranges?.[metric.key];
        if (range && max > 0) {
          const whisker = el("div", { className: "range" });
          whisker.style.left = `${(range[0] / max) * 100}%`;
          whisker.style.width = `${((range[1] - range[0]) / max) * 100}%`;
          track.append(whisker);
        }
        const pct = spread(r, metric);
        const rowClass = r === lowestWithFees(data.runners, metric) ? "row lowest-fees"
          : !eligible(r, metric) ? "row caveated" : value === top ? "row best" : "row";
        return mark(el("div", { className: rowClass, title: `${r.label} · ${rangeText(r, metric)}` },
          el("span", { className: "name" }, swatch(r), r.provider_name, badge(r)),
          track,
          el("span", { className: "val" }, fmt(value, metric), caveat(r, metric), rowClass === "row lowest-fees"
            ? el("span", { className: "spread", textContent: "+ fees" })
            : pct === null ? null : el("span", { className: "spread", textContent: `±${pct}%` }))), r);
      })));
  }
}

// Runners that no other runner beats on both build time and cost.
function frontier(runners) {
  const t = (r) => r.medians.ci_job;
  const c = (r) => r.medians.ci_cost;
  return runners.filter((r) => !runners.some((o) => o !== r && t(o) <= t(r) && c(o) <= c(r) && (t(o) < t(r) || c(o) < c(r))));
}

function niceStep(span, count) {
  const raw = span / count || 1;
  const power = 10 ** Math.floor(Math.log10(raw));
  return [1, 2, 5, 10].map((f) => f * power).find((step) => step >= raw);
}

let measurer;
function textWidth(text, font) {
  measurer ??= document.createElement("canvas").getContext("2d");
  measurer.font = font;
  return measurer.measureText(text).width;
}

let scatterView = null;

function renderScatter(view) {
  scatterView = view;
  drawScatter();
}

// Drawn at the container's pixel width, so text stays the same size on every screen.
function drawScatter() {
  const node = document.getElementById("scatter");
  const { runners, metrics } = scatterView;
  const cost = metrics.find((m) => m.key === "ci_cost");
  const points = runners.filter((r) => r.medians.ci_job && r.medians.ci_cost);
  const unpriced = runners.filter((r) => !points.includes(r));
  node.replaceChildren();
  if (points.length < 2) return;
  const front = frontier(points.filter((r) => eligible(r, cost))).sort((a, b) => a.medians.ci_job - b.medians.ci_job);

  const width = node.clientWidth;
  node.dataset.width = width;
  const height = Math.round(Math.min(Math.max(width * 0.5, 340), 540));
  const pad = { top: 36, right: 16, bottom: 52, left: 56 };
  const plotW = width - pad.left - pad.right;
  const plotH = height - pad.top - pad.bottom;
  const secs = points.map((r) => r.medians.ci_job);
  const step = niceStep(Math.max(...secs) - Math.min(...secs), width < 600 ? 4 : 7);
  const x0 = Math.floor(Math.min(...secs) / step) * step;
  const x1 = Math.max(Math.ceil(Math.max(...secs) / step) * step, x0 + step);
  const cents = points.map((r) => r.medians.ci_cost * 100);
  const yStep = niceStep(Math.max(...cents), 5);
  const yTicks = Array.from({ length: Math.ceil(Math.max(...cents) / yStep) + 1 }, (_, i) => Number((i * yStep).toPrecision(3)));
  const hi = yTicks.at(-1);
  const sx = (v) => pad.left + ((v - x0) / (x1 - x0)) * plotW;
  const sy = (c) => pad.top + ((hi - c) / hi) * plotH;

  const chart = svg("svg", { width, height, viewBox: `0 0 ${width} ${height}`, role: "img", "aria-label": "CI job time against cost per job for each runner" });
  const grid = svg("g", { class: "axis" });
  for (let v = x0; v <= x1 + step / 1000; v += step) {
    grid.append(svg("line", { x1: sx(v), x2: sx(v), y1: pad.top, y2: pad.top + plotH }),
      svg("text", { x: sx(v), y: pad.top + plotH + 18, "text-anchor": "middle" }, `${Math.round(v * 10) / 10}`));
  }
  for (const c of yTicks) {
    grid.append(svg("line", { x1: pad.left, x2: pad.left + plotW, y1: sy(c), y2: sy(c) }),
      svg("text", { x: pad.left - 8, y: sy(c) + 4, "text-anchor": "end" }, `${c}¢`));
  }
  grid.append(svg("text", { class: "title", x: pad.left + plotW / 2, y: height - 10, "text-anchor": "middle" }, "CI job (s) · further left is faster"),
    svg("text", { class: "title", x: pad.left - 8, y: 16 }, "Cost per CI job · lower is cheaper"));
  chart.append(grid);
  if (front.length > 1) {
    chart.append(svg("polyline", { class: "frontier", points: front.map((r) => `${sx(r.medians.ci_job)},${sy(r.medians.ci_cost * 100)}`).join(" ") }));
  }

  // Each label goes in the first spot around its dot that doesn't overlap a dot or another label.
  // The far spots get a leader line back to the dot.
  const family = getComputedStyle(node).fontFamily;
  const taken = points.map((r) => {
    const [x, y] = [sx(r.medians.ci_job), sy(r.medians.ci_cost * 100)];
    return [x - 7, y - 7, x + 7, y + 7];
  });
  const clear = (box) => box[0] >= pad.left + 2 && box[2] <= width && box[1] >= pad.top - 6 && box[3] <= pad.top + plotH
    && !taken.some((t) => box[0] < t[2] + 2 && box[2] + 2 > t[0] && box[1] < t[3] + 1 && box[3] + 1 > t[1]);
  const order = [...front, ...points.filter((r) => !front.includes(r)).sort((a, b) => a.medians.ci_job - b.medians.ci_job)];
  const groups = new Map();
  for (const r of order) {
    const [x, y] = [sx(r.medians.ci_job), sy(r.medians.ci_cost * 100)];
    const onFront = front.includes(r);
    const w = textWidth(r.provider_name, `${onFront ? 600 : 400} 12px ${family}`);
    const near = [[10, 0], [-10 - w, 0], [-w / 2, -16], [-w / 2, 15], [8, -12], [8, 12], [-8 - w, -12], [-8 - w, 12]];
    const far = [[18, -26], [18, 26], [-18 - w, -26], [-18 - w, 26], [-w / 2, -34], [-w / 2, 34]];
    const spots = [...near, ...far].map(([dx, dy]) => [x + dx, y + dy + 4]);
    const box = ([tx, ty]) => [tx, ty - 11, tx + w, ty + 2];
    const index = spots.findIndex((s) => clear(box(s)));
    const spot = spots[index];
    const [tx, ty] = spot ?? spots[0];
    let leader = null;
    if (spot) {
      taken.push(box(spot));
      if (index >= near.length) {
        const [ax, ay] = [Math.min(Math.max(x, tx), tx + w), ty < y ? ty + 2 : ty - 11];
        const d = Math.hypot(ax - x, ay - y);
        leader = svg("line", { class: "leader", x1: x + ((ax - x) / d) * 7, y1: y + ((ay - y) / d) * 7, x2: ax, y2: ay });
      }
    }
    const tip = `${r.provider_name} · ${r.label}\n${fmt(r.medians.ci_job, { label: "" })} s · ${compact(r.medians.ci_cost, cost)} per job${eligible(r, cost) ? "" : " + fees"}`;
    groups.set(r, svg("g", { class: `${onFront ? "pt front" : "pt"}${featured(r) ? " featured" : ""}` },
      svg("title", {}, tip),
      leader,
      svg("circle", { class: eligible(r, cost) ? "dot" : "dot hollow", cx: x, cy: y, r: 6, style: `--provider:${color(r.provider)}` }),
      svg("text", { class: spot ? "name" : "name spare", x: tx, y: ty }, r.provider_name)));
  }
  chart.append(...points.map((r) => groups.get(r)));
  node.append(chart);

  const notes = ["Bottom left is best."];
  if (front.length) notes.push(`The dashed line joins the runners that nothing beats on both speed and cost: ${front.map((r) => r.provider_name).join(", ")}.`);
  if (points.some((r) => !eligible(r, cost))) notes.push("Hollow dots leave out plan or other fees.");
  if (chart.querySelector(".spare")) notes.push("Where dots crowd together, hover or tap one to see its name.");
  const names = (list) => list.map((r) => r.provider_name).join(", ");
  const noPrice = unpriced.filter((r) => !r.medians.ci_cost);
  const noJob = unpriced.filter((r) => r.medians.ci_cost && !r.medians.ci_job);
  if (noPrice.length) notes.push(`Not shown, no price: ${names(noPrice)}.`);
  if (noJob.length) notes.push(`Not shown, CI job not measured yet: ${names(noJob)}.`);
  node.append(el("p", { className: "caption scatter-notes", textContent: notes.join(" ") }));
}

function enableScatterResize() {
  const node = document.getElementById("scatter");
  new ResizeObserver(() => {
    if (scatterView && String(node.clientWidth) !== node.dataset.width) drawScatter();
  }).observe(node);
}

let comparePicks = (new URLSearchParams(location.search).get("compare") ?? "").split(",").filter(Boolean);

function saveCompare() {
  const url = new URL(location.href);
  url.searchParams.set("compare", comparePicks.join(","));
  history.replaceState(null, "", url);
}

// GitHub against the fastest CI job, or the two fastest when there's no GitHub runner.
function defaultCompare(runners, metrics) {
  const order = ranked(runners, metrics.find((m) => m.key === "ci_job"));
  const first = runners.find(featured) ?? runners.find((r) => r.provider === "github") ?? order[1];
  const second = first && featured(first) ? runners.find((r) => r.provider === "github") : undefined;
  if (second) return [first.label, second.label];
  return [first, order.find((r) => r !== first)].filter(Boolean).map((r) => r.label);
}

function compareValue(value, metric) {
  return metric.key === "ci_cost" ? compact(value, metric) : fmt(value, metric);
}

function renderCompare(data) {
  const node = document.getElementById("compare");
  const { runners, metrics } = data;
  const byLabel = new Map(runners.map((r) => [r.label, r]));
  let chosen = comparePicks.filter((label) => byLabel.has(label));
  if (chosen.length < 2) chosen = defaultCompare(runners, metrics);
  if (chosen.length < 2) return;
  const picked = chosen.map((label) => byLabel.get(label));
  const [base, ...others] = picked;

  const sorted = [...runners].sort((a, b) => featured(b) - featured(a) || a.provider_name.localeCompare(b.provider_name) || a.label.localeCompare(b.label));
  const selects = [0, 1, 2].map((i) => {
    const select = el("select", {},
      ...(i === 2 ? [el("option", { value: "", textContent: "Add a third runner" })] : []),
      ...sorted.map((r) => el("option", { value: r.label, textContent: `${r.provider_name} · ${r.label}`, selected: r.label === chosen[i] })));
    select.setAttribute("aria-label", i === 2 ? "Third runner" : i ? "Second runner" : "First runner");
    select.addEventListener("change", () => {
      const next = [...chosen];
      next[i] = select.value;
      comparePicks = [...new Set(next.filter(Boolean))];
      saveCompare();
      renderCompare(data);
    });
    return select;
  });

  const summary = others.map((r) => {
    let better = 0;
    let worse = 0;
    let counted = 0;
    for (const m of metrics.filter((m) => m.group !== HARDWARE)) {
      const ratio = relative(r.medians[m.key], base.medians[m.key], m);
      if (ratio === null) continue;
      counted++;
      if (ratio >= 1.05) better++;
      else if (ratio <= 1 / 1.05) worse++;
    }
    const same = counted - better - worse;
    return el("li", {}, swatch(r), el("strong", { textContent: r.provider_name }),
      ` is better than ${base.provider_name} on ${better} of ${counted} workload and platform metrics, worse on ${worse}${same ? ` and about the same on ${same}` : ""}.`);
  });

  const tableNode = el("table", { id: "compare-table" });
  table(
    tableNode,
    ["Metric", ...picked.map((r) => el("th", { className: "provider", style: `--provider:${color(r.provider)}` },
      r.provider_name, el("span", { className: "sub", textContent: r.label })))],
    groupedRows(metrics.filter((m) => picked.some((r) => r.medians[m.key] !== null)), picked.length + 1, (m) => {
      const values = picked.map((r) => (eligible(r, m) ? r.medians[m.key] : null)).filter((v) => v !== null);
      const top = values.length > 1 ? (m.higher_is_better ? Math.max(...values) : Math.min(...values)) : null;
      return [
        el("td", {}, m.label.replace(/^\$ per (.*)/, "Cost per $1"), hint(m)),
        ...picked.map((r) => {
          const value = r.medians[m.key];
          const ratio = r === base ? null : relative(value, base.medians[m.key], m);
          const className = value !== null && value === top && eligible(r, m) ? "num win" : eligible(r, m) ? "num" : "num caveated";
          const cell = el("td", { className, title: rangeText(r, m) }, compareValue(value, m), value === null ? null : caveat(r, m),
            ratio === null ? null : el("span", { className: "sub", textContent: comparison(ratio, m) }));
          return cell;
        }),
      ];
    }),
  );

  node.replaceChildren(
    el("div", { className: "compare-picks" }, selects[0], el("span", { className: "versus", textContent: "vs" }), selects[1], selects[2]),
    el("ul", { className: "compare-summary" }, ...summary),
    el("p", { className: "caption", textContent: `Each multiple compares with ${base.provider_name} · bold is the best of these runners` }),
    el("div", { className: "scroll" }, tableNode),
  );
}

// Miller projection in degree units, matching scripts/worldmap.py.
function project([lat, lon]) {
  return [lon, (-180 / Math.PI) * 1.25 * Math.log(Math.tan(Math.PI / 4 + (0.4 * lat * Math.PI) / 180))];
}

// Frames the runners of every tab, so the map stays still when switching tabs.
function mapFrame(runners) {
  const points = runners.filter((r) => r.coordinates).map((r) => project(r.coordinates));
  const xs = points.map((p) => p[0]);
  const ys = points.map((p) => p[1]);
  const x = Math.min(...xs) - 14;
  const width = Math.max(...xs) + 14 - x;
  let y = Math.min(...ys) - 10;
  let height = Math.max(...ys) + 10 - y;
  const minHeight = width / 2.6;
  if (height < minHeight) {
    y -= (minHeight - height) / 2;
    height = minHeight;
  }
  return { x, y, width, height };
}

function renderMap(data, everyRunner) {
  const node = document.getElementById("map");
  const frame = mapFrame(everyRunner);
  const cities = new Map();
  for (const r of data.runners.filter((r) => r.coordinates)) {
    if (!cities.has(r.location)) cities.set(r.location, { name: r.location, point: project(r.coordinates), runners: [] });
    cities.get(r.location).runners.push(r);
  }
  // Cities closer than 3% of the map's width share a marker.
  const markers = [];
  for (const city of [...cities.values()].sort((a, b) => b.runners.length - a.runners.length)) {
    const near = markers.find((m) => Math.hypot(m.point[0] - city.point[0], m.point[1] - city.point[1]) < frame.width * 0.03);
    if (near) near.cities.push(city);
    else markers.push({ point: city.point, cities: [city] });
  }

  const world = svg("svg", { viewBox: `${frame.x} ${frame.y} ${frame.width} ${frame.height}`, "aria-hidden": "true" }, svg("use", { href: "land.svg#land" }));
  const canvas = el("div", { className: "map-canvas", style: `aspect-ratio:${frame.width} / ${frame.height}` }, world);
  const list = el("ul", { className: "map-list" });

  markers.forEach((marker, i) => {
    const runners = marker.cities.flatMap((c) => c.runners);
    const providers = [...new Map(runners.map((r) => [r.provider, r])).values()];
    const pin = el("span", {
      className: "pin",
      title: marker.cities.map((c) => `${c.name}: ${c.runners.map((r) => r.provider_name).join(", ")}`).join("\n"),
      style: `left:${((marker.point[0] - frame.x) / frame.width) * 100}%;top:${((marker.point[1] - frame.y) / frame.height) * 100}%`,
    }, ...providers.map((r) => el("span", { className: "dot", style: `background:${color(r.provider)}` })));
    pin.dataset.marker = i;
    canvas.append(pin);
    for (const city of marker.cities) {
      const item = el("li", {},
        el("span", { className: "where", textContent: city.name }),
        el("span", { className: "who" }, ...city.runners.map((r) => mark(el("span", { className: "nowrap" }, swatch(r), r.provider_name, badge(r)), r))));
      item.dataset.marker = i;
      list.append(item);
    }
  });

  const focus = (marker) => {
    node.classList.toggle("focus", marker !== null);
    for (const item of node.querySelectorAll("[data-marker]")) item.classList.toggle("on", item.dataset.marker === marker);
  };
  for (const item of [...canvas.querySelectorAll(".pin"), ...list.children]) {
    item.addEventListener("mouseenter", () => focus(item.dataset.marker));
    item.addEventListener("mouseleave", () => focus(null));
  }
  node.append(canvas, list);
}

function renderErrors(data) {
  document.getElementById("errors-section").hidden = !data.errors.length;
  document.getElementById("errors").append(...data.errors.map((e) =>
    el("li", {}, el("code", { textContent: e.label }), ` ${e.benchmark} (run ${e.run_id}): ${e.error}`)));
}

function render(data, platform, afterRender) {
  // Featured runners first; the sort is stable, so the rest keep the data's order.
  const runners = data.runners.filter((r) => r.platform === platform).sort((a, b) => featured(b) - featured(a));
  const labels = new Set(runners.map((r) => r.label));
  const view = { ...data, runners, errors: data.errors.filter((e) => labels.has(e.label)) };
  for (const id of ["stats", "benchmarks", "runners", "map", "custom", "boards", "compare", "errors"]) {
    document.getElementById(id).replaceChildren();
  }
  document.getElementById("meta").textContent =
    `Updated ${new Date(data.generated_at).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric" })} · median of 3 runs · benchmark v${data.benchmark_versions.join(", ")}`;
  renderStats(view);
  renderTables(view);
  renderScatter(view);
  renderCustom(view);
  renderBoards(view);
  renderCompare(view);
  renderMap(view, data.runners);
  renderErrors(view);
  renderCaveats(runners);
  afterRender();
}

function renderTabs(data, onSelect) {
  const container = document.getElementById("tabs");
  const platforms = PLATFORMS.filter(([platform]) => data.runners.some((r) => r.platform === platform));
  const select = (platform) => {
    for (const tab of container.children) tab.setAttribute("aria-selected", tab.dataset.platform === platform);
    onSelect(platform);
  };
  for (const [platform, label] of platforms) {
    const count = data.runners.filter((r) => r.platform === platform).length;
    const tab = el("button", { type: "button", className: "tab", textContent: label }, el("span", { className: "count", textContent: count }));
    tab.setAttribute("role", "tab");
    tab.dataset.platform = platform;
    tab.addEventListener("click", () => {
      history.replaceState(null, "", platform === PLATFORMS[0][0] ? location.pathname + location.search : `#${platform}`);
      select(platform);
    });
    container.append(tab);
  }
  const fromHash = location.hash.slice(1);
  select(platforms.some(([platform]) => platform === fromHash) ? fromHash : platforms[0][0]);
}

function enableHeatMap(node) {
  const toggle = document.getElementById("heat-toggle");
  const legend = document.getElementById("heat-legend");
  const apply = () => {
    node.classList.toggle("heat", toggle.checked);
    legend.hidden = !toggle.checked;
  };
  // On unless the visitor turned it off, which stores "".
  toggle.checked = localStorage.getItem("heat") !== "";
  toggle.addEventListener("change", () => {
    localStorage.setItem("heat", toggle.checked ? "1" : "");
    apply();
  });
  apply();
}

// Off unless the visitor turned it on, which stores "1".
function enableVsGithub(node) {
  const toggle = document.getElementById("vs-toggle");
  const control = document.getElementById("vs-control");
  const legend = document.getElementById("vs-legend");
  const [heatBest, , heatWorst] = document.getElementById("heat-legend").children;
  const apply = () => {
    const on = toggle.checked && !control.hidden;
    node.classList.toggle("vs", on);
    legend.hidden = !on;
    heatBest.textContent = on ? "4× better than GitHub" : "best";
    heatWorst.textContent = on ? "4× worse" : "¼ or worse";
  };
  toggle.checked = localStorage.getItem("vs") === "1";
  toggle.addEventListener("change", () => {
    localStorage.setItem("vs", toggle.checked ? "1" : "");
    apply();
  });
  return apply;
}

// Scrolls without touching location.hash, which holds the selected platform tab.
function enableSectionNav() {
  const nav = document.querySelector(".section-nav");
  const links = [...nav.querySelectorAll("a")];
  const sections = links.map((a) => document.querySelector(a.getAttribute("href")));
  const bar = nav.querySelector(".wrap");
  let shown;
  for (const [i, a] of links.entries()) {
    a.addEventListener("click", (e) => {
      e.preventDefault();
      sections[i].scrollIntoView({ behavior: "smooth" });
    });
  }
  const update = () => {
    const line = nav.offsetHeight + 24;
    let current = -1;
    sections.forEach((s, i) => {
      if (s.getBoundingClientRect().top <= line) current = i;
    });
    if (innerHeight + scrollY >= document.documentElement.scrollHeight - 2) current = sections.length - 1;
    if (current === shown) return;
    shown = current;
    links.forEach((a, i) => a.classList.toggle("active", i === current));
    const a = links[current];
    if (a) bar.scrollLeft = a.offsetLeft - (bar.clientWidth - a.offsetWidth) / 2;
  };
  addEventListener("scroll", update, { passive: true });
  update();
}

async function main() {
  const data = await (await fetch("data.json", { cache: "no-cache" })).json();
  color = (provider) => data.colors[provider];
  const version = Math.max(...data.benchmark_versions);
  Object.assign(document.getElementById("version"), { textContent: `v${version}`, title: `Benchmark version ${version}` });
  const resetHighlights = enableHighlighting(document.getElementById("benchmarks"));
  const applySort = enableSorting(document.getElementById("benchmarks"));
  enableHeatMap(document.getElementById("benchmarks"));
  const applyVs = enableVsGithub(document.getElementById("benchmarks"));
  enableScatterResize();
  document.querySelectorAll(".scroll").forEach(showOverflow);
  renderTabs(data, (platform) =>
    render(data, platform, () => {
      resetHighlights();
      applySort();
      applyVs();
    }),
  );
  enableSectionNav();
}

main();
