import { describe, expect, it } from "vitest"
import { libScript } from "../src/lib.ts"

// The page's own pure logic, evaluated from the exact source the page embeds.
interface Segment { readonly text: string; readonly cls: string }
interface LogEvent { readonly seq: number; readonly step: string; readonly fd: string; readonly text: string; readonly at: number }
interface EventsReply { readonly events: Array<LogEvent>; readonly next: number; readonly done: boolean }
interface Lib {
  parseAnsi(input: string): Array<Segment>
  parseRoute(hash: string): Record<string, string>
  routeHash(route: Record<string, string>): string
  applyEvents(state: { next: number; lines: Array<LogEvent> }, reply: EventsReply): { ok: boolean; reason?: string; added?: number; done?: boolean }
  visibleRange(total: number, scrollTop: number, viewportPx: number, rowPx: number, overscan: number): { start: number; end: number }
}

const lib = new Function(libScript + "\nreturn { parseAnsi, parseRoute, routeHash, applyEvents, visibleRange };")() as Lib

const ESC = "\u001b"
const ALLOWED_CLASS = /^(ansi-bold|ansi-fg(1[0-5]|[0-9]))$/

// Silent failure: a hostile log line or PR title is turned into markup, a link, or a layout change.
describe("terminal text from a hostile log line", () => {
  it("keeps markup and script text as plain text", () => {
    const line = "<img src=x onerror=alert(1)><script>steal()</script>&amp;"
    const segments = lib.parseAnsi(line)
    expect(segments.map((s) => s.text).join("")).toBe(line)
    expect(segments.every((s) => s.cls === "")).toBe(true)
  })

  it("drops OSC hyperlinks, cursor moves and window titles, and keeps the visible text", () => {
    const line = ESC + "]8;;javascript:alert(1)\u0007click" + ESC + "]8;;\u0007 " + ESC + "[2J" + ESC + "]0;pwned\u0007ok"
    const text = lib.parseAnsi(line).map((s) => s.text).join("")
    expect(text).toBe("click ok")
  })

  it("never yields an escape or a control character in any segment", () => {
    const hostile = "a\u0000b\u0007c" + ESC + "[31;1mred" + ESC + "[0m\r" + ESC + "(0line\u007f" + ESC
    for (const segment of lib.parseAnsi(hostile)) {
      expect(segment.text).not.toMatch(/[\u0000-\u0008\u000b-\u001f\u007f]/)
    }
  })

  it("produces only whitelisted classes, whatever the SGR parameters", () => {
    const hostile = ESC + "[38;5;999;999;99999m" + ESC + "[1;31m" + ESC + "[;;x]" + "y" + ESC + "[0m"
    for (const segment of lib.parseAnsi(hostile)) {
      for (const cls of segment.cls.split(" ").filter(Boolean)) expect(cls).toMatch(ALLOWED_CLASS)
    }
  })

  it("colours and resets as a terminal does", () => {
    const segments = lib.parseAnsi("plain " + ESC + "[1;32mgreen" + ESC + "[0m after")
    expect(segments).toEqual([
      { text: "plain ", cls: "" },
      { text: "green", cls: "ansi-fg2 ansi-bold" },
      { text: " after", cls: "" },
    ])
  })
})

// Silent failure: a deep link opens the wrong job, step or line, or a hostile job name breaks the route.
describe("deep links round-trip", () => {
  it("parses back what it wrote, for names with separators and query characters", () => {
    const route = { view: "run", id: "run/9?x=1 2", job: "check/install & test", key: "pkg=a&b", step: "s#1", line: "4096" }
    expect(lib.parseRoute(lib.routeHash(route))).toEqual(route)
  })

  it("round-trips the dispatch form and the schedules, stats, and audit lists", () => {
    expect(lib.parseRoute(lib.routeHash({ view: "dispatch" }))).toEqual({ view: "dispatch" })
    const schedules = { view: "schedules", repository: "acme/shop" }
    expect(lib.parseRoute(lib.routeHash(schedules))).toEqual(schedules)
    expect(lib.parseRoute(lib.routeHash({ view: "schedules", repository: "" }))).toEqual({ view: "schedules", repository: "" })
    const stats = { view: "stats", repository: "acme/shop" }
    expect(lib.parseRoute(lib.routeHash(stats))).toEqual(stats)
    const audit = { view: "audit", repository: "acme/shop", action: "shell" }
    expect(lib.parseRoute(lib.routeHash(audit))).toEqual(audit)
    expect(lib.parseRoute(lib.routeHash({ view: "audit", repository: "", action: "" }))).toEqual({ view: "audit", repository: "", action: "" })
  })

  it("survives a malformed escape in the hash without throwing", () => {
    expect(lib.parseRoute("#/run/%E0%A4%A?job=%")).toMatchObject({ view: "run" })
  })
})

// Silent failure: a log that loses or repeats a line after a long poll resumes. The simulated server replays from
// before the cursor (an overlapping reply) and the client sometimes re-asks after a lost reply. Every line must
// appear exactly once, in order, and a hole must be refused rather than drawn.
describe("long-poll resume", () => {
  const TOTAL = 20_000
  const source: Array<LogEvent> = Array.from({ length: TOTAL }, (_, i) => ({
    seq: i, step: "step-" + (i % 3), fd: "stdout", text: "line " + i, at: i,
  }))

  const seeded = (start: number) => {
    let seed = start
    return () => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff
      return seed / 0x7fffffff
    }
  }

  const serve = (from: number, rand: () => number): EventsReply => {
    const back = rand() < 0.25 ? Math.min(from, Math.floor(rand() * 60)) : 0
    const start = from - back
    const count = 1 + Math.floor(rand() * 400)
    const events = source.slice(start, Math.min(TOTAL, start + count))
    const last = events[events.length - 1]
    const next = last === undefined ? from : last.seq + 1
    return { events, next, done: next >= TOTAL }
  }

  it("draws every line exactly once, in order, across lost and overlapping replies", () => {
    const rand = seeded(42)
    const state = { next: 0, lines: [] as Array<LogEvent> }
    let lost = 0
    let overlapped = 0
    for (let guard = 0; guard < 100_000; guard += 1) {
      if (rand() < 0.1) { lost += 1; continue } // reply lost: the client asks again from the same cursor
      const reply = serve(state.next, rand)
      if (reply.events.length > 0 && reply.events[0] !== undefined && reply.events[0].seq < state.next) overlapped += 1
      const result = lib.applyEvents(state, reply)
      expect(result.ok).toBe(true)
      if (result.done) break
    }
    expect(state.lines.map((l) => l.seq)).toEqual(source.map((l) => l.seq))
    expect(state.lines.map((l) => l.text)).toEqual(source.map((l) => l.text))
    expect(lost).toBeGreaterThan(0)
    expect(overlapped).toBeGreaterThan(0)
  })

  it("refuses a reply with a hole and leaves the log unchanged", () => {
    const state = { next: 0, lines: [] as Array<LogEvent> }
    const reply: EventsReply = { events: [source[0], source[1], source[3]] as Array<LogEvent>, next: 4, done: false }
    const result = lib.applyEvents(state, reply)
    expect(result.ok).toBe(false)
    expect(state.lines).toEqual([])
    expect(state.next).toBe(0)
  })

  it("refuses a cursor that runs ahead of the events it sent", () => {
    const state = { next: 0, lines: [] as Array<LogEvent> }
    const result = lib.applyEvents(state, { events: [source[0]] as Array<LogEvent>, next: 5, done: false })
    expect(result.ok).toBe(false)
    expect(state.lines.length).toBe(0)
  })

  it("accepts a stale reply made only of lines already held", () => {
    const state = { next: 10, lines: source.slice(0, 10) }
    const result = lib.applyEvents(state, { events: source.slice(3, 8) as Array<LogEvent>, next: 8, done: false })
    expect(result).toMatchObject({ ok: true, added: 0 })
    expect(state.next).toBe(10)
    expect(state.lines.length).toBe(10)
  })
})

// Silent failure: a long log renders a window that misses the row the reader is looking at.
describe("log window", () => {
  it("always covers the row at the scroll position while it is inside the list", () => {
    const rowPx = 20
    for (const total of [1, 7, 100_000]) {
      for (let row = 0; row < total; row += Math.max(1, Math.floor(total / 97))) {
        const range = lib.visibleRange(total, row * rowPx, 400, rowPx, 25)
        expect(range.start).toBeLessThanOrEqual(row)
        expect(range.end).toBeGreaterThan(row)
        expect(range.start).toBeGreaterThanOrEqual(0)
        expect(range.end).toBeLessThanOrEqual(total)
      }
    }
    expect(lib.visibleRange(10, 1_000_000, 400, 20, 5)).toEqual({ start: 10, end: 10 })
  })
})
