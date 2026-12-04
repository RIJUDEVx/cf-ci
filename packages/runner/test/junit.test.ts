import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { parseJUnit, readJUnit, type JUnitReport } from "../src/junit.ts"

// Failures this file is written to catch, in order of harm:
// 1. A case is weighed against the wrong file (suite name instead of testcase@file), so splitting balances the wrong shards.
// 2. A malformed or truncated report throws, failing a passing job.
// 3. A failure/error child is reported as passed, so a failing job is never retried as flaky.
// 4. A symlink in the reports directory pulls a file from outside the workspace into the timings.
// 5. Entities in test names corrupt the test ids the flaky tracker matches on.

const scratches: string[] = []

afterEach(() => {
  for (const dir of scratches.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), "cf-ci-junit-"))
  scratches.push(dir)
  return dir
}

describe("parseJUnit shapes", () => {
  it("a vitest report attributes cases to the testsuite name, which is the file path", () => {
    const report = parseJUnit(`<?xml version="1.0" encoding="UTF-8"?>
<testsuites name="vitest run" tests="2" failures="1" time="1.5">
  <testsuite name="test/split.test.ts" tests="2" failures="1" time="1.5">
    <testcase classname="split shards" name="puts slow files first" time="1.2" />
    <testcase classname="split shards" name="is deterministic" time="0.3"><failure message="expected 1 to be 2">stack</failure></testcase>
  </testsuite>
</testsuites>`)
    expect(report.cases).toEqual([
      { id: "test/split.test.ts::puts slow files first", file: "test/split.test.ts", status: "passed", ms: 1200 },
      { id: "test/split.test.ts::is deterministic", file: "test/split.test.ts", status: "failed", ms: 300 },
    ])
    expect(report.files).toEqual({ "test/split.test.ts": 1500 })
  })

  it("a testcase@file wins over the testsuite@file, which is the fallback", () => {
    const report = parseJUnit(`<testsuites><testsuite name="jest" file="__tests__/a.test.js">
  <testcase classname="a" name="one" time="0.1" />
  <testcase classname="b" name="two" file="__tests__/b.test.js" time="0.2" />
</testsuite></testsuites>`)
    expect(report.cases.map((c) => c.file)).toEqual(["__tests__/a.test.js", "__tests__/b.test.js"])
    expect(report.files).toEqual({ "__tests__/a.test.js": 100, "__tests__/b.test.js": 200 })
  })

  it("a pytest report uses testcase@file and keeps the classname in the id", () => {
    const report = parseJUnit(`<testsuite name="pytest" tests="2">
  <testcase classname="test_math.TestAdd" file="test_math.py" name="test_add" time="0.042" />
  <testcase classname="test_math.TestAdd" file="test_math.py" name="test_zero" time="0.001"><skipped message="todo" /></testcase>
</testsuite>`)
    expect(report.cases).toEqual([
      { id: "test_math.py::test_add", file: "test_math.py", status: "passed", ms: 42 },
      { id: "test_math.py::test_zero", file: "test_math.py", status: "skipped", ms: 1 },
    ])
  })

  it("an error child fails the case like a failure child does", () => {
    const report = parseJUnit(`<testsuite name="s" file="a.test.ts">
  <testcase classname="c" name="fails" time="0.01"><failure>nope</failure></testcase>
  <testcase classname="c" name="errors" time="0.02"><error message="boom">trace</error></testcase>
</testsuite>`)
    expect(report.cases.map((c) => c.status)).toEqual(["failed", "failed"])
  })

  it("a testsuite name that is not a path leaves the case fileless and out of files", () => {
    const report = parseJUnit(`<testsuite name="my suite">
  <testcase classname="C" name="t" time="0.5" />
  <testcase name="u" time="0.25" />
</testsuite>`)
    expect(report.cases).toEqual([
      { id: "C::t", status: "passed", ms: 500 },
      { id: "my suite::u", status: "passed", ms: 250 },
    ])
    expect(report.cases.every((c) => c.file === undefined)).toBe(true)
    expect(report.files).toEqual({})
  })

  it("a missing or unparseable time weighs nothing", () => {
    const report = parseJUnit(`<testsuite name="s" file="a.test.ts">
  <testcase classname="c" name="no time" />
  <testcase classname="c" name="bad time" time="soon" />
</testsuite>`)
    expect(report.cases.map((c) => c.ms)).toEqual([0, 0])
    expect(report.files).toEqual({ "a.test.ts": 0 })
  })

  it("entities in names are decoded so flaky ids match the real test names", () => {
    const report = parseJUnit(`<testsuite name="s" file="a.test.ts">
  <testcase classname="a &lt;b&gt;" name="adds &quot;q&quot; &amp; &#65;&#x42;" time="0.01" />
</testsuite>`)
    expect(report.cases[0]?.id).toBe("a.test.ts::adds \"q\" & AB")
  })

  it("a truncated report keeps its earlier cases instead of throwing", () => {
    const whole = `<testsuites><testsuite name="s" file="a.test.ts">
  <testcase classname="c" name="first" time="0.1" />
  <testcase classname="c" name="second" time="0.2"><failure>no`
    let report: JUnitReport | undefined
    expect(() => {
      report = parseJUnit(whole)
    }).not.toThrow()
    expect(report?.cases).toEqual([{ id: "a.test.ts::first", file: "a.test.ts", status: "passed", ms: 100 }])
    expect(report?.files).toEqual({ "a.test.ts": 100 })
  })
})

describe("readJUnit", () => {
  it("reads the reports under root matching the patterns and merges them", async () => {
    const root = scratch()
    mkdirSync(join(root, "reports", "nested"), { recursive: true })
    writeFileSync(
      join(root, "reports", "a.xml"),
      `<testsuite name="s" file="a.test.ts"><testcase classname="c" name="one" time="0.1" /></testsuite>`,
    )
    writeFileSync(
      join(root, "reports", "nested", "b.xml"),
      `<testsuite name="s" file="a.test.ts"><testcase classname="c" name="two" time="0.2" /></testsuite>`,
    )
    writeFileSync(join(root, "reports", "ignore.txt"), "not xml")
    const report = await readJUnit(root, ["reports/**/*.xml"])
    expect(report.cases.map((c) => c.id)).toEqual(["a.test.ts::one", "a.test.ts::two"])
    expect(report.files).toEqual({ "a.test.ts": 300 })
  })

  it("a missing root, no patterns, and no matches are all an empty report", async () => {
    const root = scratch()
    expect(await readJUnit(join(root, "absent"), ["**/*.xml"])).toEqual({ files: {}, cases: [] })
    expect(await readJUnit(root, [])).toEqual({ files: {}, cases: [] })
    expect(await readJUnit(root, ["reports/**/*.xml"])).toEqual({ files: {}, cases: [] })
  })

  it("a symlink to a report outside the root is never read", async () => {
    const root = scratch()
    const outside = scratch()
    mkdirSync(join(root, "reports"))
    writeFileSync(
      join(outside, "evil.xml"),
      `<testsuite name="s" file="evil.test.ts"><testcase classname="c" name="evil" time="9" /></testsuite>`,
    )
    symlinkSync(join(outside, "evil.xml"), join(root, "reports", "link.xml"))
    const report = await readJUnit(root, ["reports/**/*.xml"])
    expect(report).toEqual({ files: {}, cases: [] })
  })
})
