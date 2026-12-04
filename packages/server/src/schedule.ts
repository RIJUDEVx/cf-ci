/**
 * Five-field cron plus an IANA time zone, with no clock, no randomness and no I/O.
 *
 * Supported: ranges (`1-5`), lists (`1,15`), steps (`*\/15`, `2-59/10`), month and
 * weekday names (`JAN`, `MON`, case-insensitive), and Sunday as either 0 or 7.
 * A day matches when the day-of-month OR the day-of-week matches, with the usual
 * exception: when one of the two fields is `*`, the other one decides alone.
 *
 * Daylight saving: the scan walks real instants, so a wall time skipped by
 * spring-forward never matches and the fire lands on the next valid minute; the
 * repeated hour of fall-back matches twice as instants but both carry the same
 * wall time, and the second one is skipped, so a schedule runs once.
 */

export interface CronSpec {
  readonly minute: ReadonlyArray<number>
  readonly hour: ReadonlyArray<number>
  readonly dayOfMonth: ReadonlyArray<number>
  readonly month: ReadonlyArray<number>
  readonly dayOfWeek: ReadonlyArray<number>
  readonly dayOfMonthStar: boolean
  readonly dayOfWeekStar: boolean
}

const MONTHS: Readonly<Record<string, number>> = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12,
}
const WEEKDAYS: Readonly<Record<string, number>> = {
  sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6,
}

const parseValue = (text: string, field: string, min: number, max: number, names: Readonly<Record<string, number>>): number => {
  const named = names[text.toLowerCase()]
  const value = named === undefined ? Number(text) : named
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`cron: field ${field}: ${JSON.stringify(text)} is outside ${min}-${max}`)
  }
  return value
}

/** Parses one field. `*` covers everything; anything else lists explicit values. */
const parseField = (text: string, field: string, min: number, max: number, names: Readonly<Record<string, number>> = {}): { readonly values: Array<number>; readonly star: boolean } => {
  if (text === "*") {
    const values: Array<number> = []
    for (let v = min; v <= max; v++) values.push(v)
    return { values, star: true }
  }
  if (text === "") throw new Error(`cron: field ${field} is empty`)
  const values = new Set<number>()
  for (const part of text.split(",")) {
    const slash = part.indexOf("/")
    const base = slash < 0 ? part : part.slice(0, slash)
    const stepText = slash < 0 ? undefined : part.slice(slash + 1)
    const step = stepText === undefined ? 1 : Number(stepText)
    if (stepText !== undefined && (!Number.isInteger(step) || step < 1)) {
      throw new Error(`cron: field ${field}: step ${JSON.stringify(stepText)} must be a positive integer`)
    }
    let from: number
    let to: number
    if (base === "*") {
      from = min
      to = max
    } else {
      const dash = base.indexOf("-")
      if (dash < 0) {
        from = parseValue(base, field, min, max, names)
        to = from
      } else {
        from = parseValue(base.slice(0, dash), field, min, max, names)
        to = parseValue(base.slice(dash + 1), field, min, max, names)
        if (from > to) throw new Error(`cron: field ${field}: range ${JSON.stringify(base)} runs backwards`)
      }
    }
    for (let v = from; v <= to; v += step) values.add(v)
  }
  if (values.size === 0) throw new Error(`cron: field ${field} matches nothing`)
  return { values: [...values].sort((a, b) => a - b), star: false }
}

export const parseCron = (source: string): CronSpec => {
  const fields = source.trim().split(/\s+/)
  if (fields.length !== 5 || fields.some((f) => f === undefined || f === "")) {
    throw new Error(`cron: expected 5 fields (minute hour day-of-month month day-of-week), got ${JSON.stringify(source)}`)
  }
  const [minuteText, hourText, domText, monthText, dowText] = fields as [string, string, string, string, string]
  const minute = parseField(minuteText, "minute", 0, 59)
  const hour = parseField(hourText, "hour", 0, 23)
  const dom = parseField(domText, "day-of-month", 1, 31)
  const month = parseField(monthText, "month", 1, 12, MONTHS)
  const dow = parseField(dowText, "day-of-week", 0, 7, WEEKDAYS)
  return {
    minute: minute.values,
    hour: hour.values,
    dayOfMonth: dom.values,
    month: month.values,
    // Sunday is both 0 and 7 in the source; it is one day here.
    dayOfWeek: [...new Set(dow.values.map((v) => (v === 7 ? 0 : v)))].sort((a, b) => a - b),
    dayOfMonthStar: dom.star,
    dayOfWeekStar: dow.star,
  }
}

const formatters = new Map<string, Intl.DateTimeFormat>()

/** Throws when the zone is unknown. Cached: one formatter per zone name. */
export const zoneFormatter = (timeZone: string): Intl.DateTimeFormat => {
  const held = formatters.get(timeZone)
  if (held !== undefined) return held
  let formatter: Intl.DateTimeFormat
  try {
    formatter = new Intl.DateTimeFormat("en-US", {
      timeZone, year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", hourCycle: "h23",
    })
  } catch {
    throw new Error(`cron: unknown time zone ${JSON.stringify(timeZone)}`)
  }
  // A zone name the constructor accepts but cannot format with is not usable either.
  try {
    formatter.format(Date.UTC(2026, 0, 1))
  } catch {
    throw new Error(`cron: unknown time zone ${JSON.stringify(timeZone)}`)
  }
  formatters.set(timeZone, formatter)
  return formatter
}

interface Wall { readonly y: number; readonly mo: number; readonly d: number; readonly h: number; readonly mi: number }

const wallOf = (formatter: Intl.DateTimeFormat, instant: number): Wall => {
  let y = 0
  let mo = 0
  let d = 0
  let h = 0
  let mi = 0
  for (const part of formatter.formatToParts(instant)) {
    if (part.type === "year") y = Number(part.value)
    else if (part.type === "month") mo = Number(part.value)
    else if (part.type === "day") d = Number(part.value)
    else if (part.type === "hour") h = Number(part.value)
    else if (part.type === "minute") mi = Number(part.value)
  }
  // Defensive: some locales report midnight as hour 24 of the day just ended.
  if (h === 24) h = 0
  return { y, mo, d, h, mi }
}

const wallMillis = (formatter: Intl.DateTimeFormat, instant: number): number => {
  const w = wallOf(formatter, instant)
  return Date.UTC(w.y, w.mo - 1, w.d, w.h, w.mi)
}

const daysInMonth = (y: number, mo: number): number => new Date(Date.UTC(y, mo, 0)).getUTCDate()
const weekdayOf = (y: number, mo: number, d: number): number => new Date(Date.UTC(y, mo - 1, d)).getUTCDay()

const dayMatches = (spec: CronSpec, y: number, mo: number, d: number): boolean => {
  if (spec.dayOfMonthStar && spec.dayOfWeekStar) return true
  if (spec.dayOfMonthStar) return spec.dayOfWeek.includes(weekdayOf(y, mo, d))
  if (spec.dayOfWeekStar) return spec.dayOfMonth.includes(d)
  return spec.dayOfMonth.includes(d) || spec.dayOfWeek.includes(weekdayOf(y, mo, d))
}

/** First entry strictly greater than `after`, or undefined when the day is spent. */
const nextGreater = (values: ReadonlyArray<number>, after: number): number | undefined =>
  values.find((v) => v > after)

/**
 * The next wall-clock minute at or after `start` that the schedule matches.
 * Minute-aligned and strictly date-ordered, so the caller converts one wall
 * time to one instant. Throws when nothing matches within 8 years (for example
 * February 30th): a schedule that can never fire is reported, not armed.
 */
const nextWall = (spec: CronSpec, start: Wall): Wall => {
  let y = start.y
  let mo = start.mo
  let d = start.d
  let h = start.h
  let mi = start.mi
  // A full day is at most a few loop turns (one per field jump); 3000 days is 8 years.
  for (let guard = 0; guard < 3000; guard++) {
    if (!spec.month.includes(mo)) {
      const coming = nextGreater(spec.month, mo)
      if (coming === undefined) {
        y += 1
        mo = spec.month[0] as number
      } else {
        mo = coming
      }
      d = 1
      h = 0
      mi = 0
      continue
    }
    const dim = daysInMonth(y, mo)
    if (d > dim) {
      mo += 1
      if (mo > 12) {
        mo = 1
        y += 1
      }
      d = 1
      h = 0
      mi = 0
      continue
    }
    if (!dayMatches(spec, y, mo, d)) {
      d += 1
      h = 0
      mi = 0
      continue
    }
    if (!spec.hour.includes(h)) {
      const coming = nextGreater(spec.hour, h)
      if (coming === undefined) {
        d += 1
        h = 0
      } else {
        h = coming
      }
      mi = 0
      continue
    }
    if (!spec.minute.includes(mi)) {
      const coming = nextGreater(spec.minute, mi)
      if (coming === undefined) {
        mi = spec.minute[0] as number
        h += 1
        if (h > 23) {
          h = 0
          d += 1
        }
      } else {
        mi = coming
      }
      continue
    }
    return { y, mo, d, h, mi }
  }
  throw new Error("cron: no matching minute within 8 years; the schedule can never fire")
}

const SCAN_BACK = 180
const SCAN_FORWARD = 300

/**
 * The instant a wall-clock minute means in `zone`, relative to `afterMillis`.
 * In the repeated hour both occurrences share one wall time and this returns
 * the earliest one: when that is not after `afterMillis` the caller moves on,
 * so the hour runs once. A wall time skipped by spring-forward has no instant;
 * this returns the next valid minute, so the schedule fires once, late.
 */
const wallToInstant = (target: Wall, formatter: Intl.DateTimeFormat, afterMillis: number, again: (from: number) => number): number => {
  const t0 = Date.UTC(target.y, target.mo - 1, target.d, target.h, target.mi)
  const offset = (t: number): number => wallMillis(formatter, t) - t
  let at = t0 - offset(t0)
  at = t0 - offset(at)
  at = t0 - offset(at)
  const seen = wallMillis(formatter, at)
  if (seen === t0) {
    // The wall time exists. It may exist twice (fall-back): take the earliest.
    let first = at
    for (let k = 1; k <= SCAN_BACK; k++) {
      const before = at - k * 60_000
      if (wallMillis(formatter, before) !== t0) break
      first = before
    }
    return first > afterMillis ? first : again(first)
  }
  if (seen > t0) {
    // The wall time is inside a spring-forward gap: back up to the gap's end,
    // the first instant whose wall is past the target. That is the next valid minute.
    let end = at
    for (let k = 0; k < SCAN_FORWARD; k++) {
      const before = end - 60_000
      if (wallMillis(formatter, before) <= t0) break
      end = before
    }
    if (wallMillis(formatter, end) === t0) {
      let first = end
      for (let k = 1; k <= SCAN_BACK; k++) {
        const before = end - k * 60_000
        if (wallMillis(formatter, before) !== t0) break
        first = before
      }
      return first > afterMillis ? first : again(first)
    }
    return end > afterMillis ? end : again(end)
  }
  // Landed early: step forward to the first instant at or past the target.
  let end = at
  for (let k = 0; k < SCAN_FORWARD; k++) {
    end += 60_000
    const w = wallMillis(formatter, end)
    if (w === t0) {
      return end > afterMillis ? end : again(end)
    }
    if (w > t0) {
      return end > afterMillis ? end : again(end)
    }
  }
  throw new Error("cron: the wall time cannot be placed in its time zone")
}

const nextSpec = (spec: CronSpec, timeZone: string, afterMillis: number, depth: number): number => {
  if (depth > 4) throw new Error("cron: cannot place the next fire after a time-zone transition")
  if (!Number.isFinite(afterMillis)) throw new Error("cron: afterMillis is not a number")
  const formatter = zoneFormatter(timeZone)
  const start = wallOf(formatter, Math.floor(afterMillis / 60_000) * 60_000 + 60_000)
  const target = nextWall(spec, start)
  return wallToInstant(target, formatter, afterMillis, (from) => nextSpec(spec, timeZone, from, depth + 1))
}

/**
 * The next fire strictly after `afterMillis`, as epoch milliseconds.
 * Throws on an invalid cron or zone, so the hub reports it against the plan.
 */
export const nextCron = (cron: string, timeZone: string, afterMillis: number): number =>
  nextSpec(parseCron(cron), timeZone, afterMillis, 0)

/** Null when the schedule is usable; otherwise the message the hub reports against the plan. */
export const scheduleProblem = (cron: string, timeZone: string): string | null => {
  try {
    // Parsing and the zone are checked, and so is that a fire exists: a valid
    // expression that matches nothing (February 30th) must not arm silently.
    nextCron(cron, timeZone, Date.now())
    return null
  } catch (e) {
    return e instanceof Error ? e.message : String(e)
  }
}
