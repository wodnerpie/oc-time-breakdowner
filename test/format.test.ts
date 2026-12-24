import { describe, expect, test } from "bun:test"
import { createRequire } from "node:module"

const require = createRequire(import.meta.url)
const fmt = require("../gui/format.js") as {
  setTz(minutes: number): void
  getTz(): number
  dur(ms: number | null | undefined): string
  durBig(ms: number | null | undefined): string
  hours(ms: number | null | undefined, digits?: number): string
  pct(frac: number | null | undefined, digits?: number): string
  int(n: number | null | undefined): string
  compact(n: number | null | undefined): string
  speed(v: number | null | undefined): string
  bytes(n: number | null | undefined): string
  date(ts: number | null | undefined, opts?: { year?: boolean }): string
  dateTime(ts: number | null | undefined, opts?: { year?: boolean; seconds?: boolean }): string
  ago(ts: number | null | undefined, now?: number): string
  parseDay(text: string, endOfDay?: boolean): number | null
  dayInput(ts: number): string
  title(text: unknown, max?: number): string
}

describe("durations", () => {
  test("compact formatting across magnitudes", () => {
    expect(fmt.dur(null)).toBe("—")
    expect(fmt.dur(0)).toBe("<1 ms")
    expect(fmt.dur(420)).toBe("420 ms")
    expect(fmt.dur(2_530)).toBe("2.53s")
    expect(fmt.dur(12_400)).toBe("12.4s")
    expect(fmt.dur(252_000)).toBe("4m 12s")
    expect(fmt.dur(3 * 3_600_000 + 7 * 60_000)).toBe("3h 07m")
    expect(fmt.dur(2 * 86_400_000 + 4 * 3_600_000)).toBe("2d 4h")
  })

  test("hero durations keep days for long spans", () => {
    expect(fmt.durBig(40 * 86_400_000 + 9 * 3_600_000)).toBe("40d 9h")
    expect(fmt.durBig(7 * 3_600_000 + 42 * 60_000)).toBe("7h 42m")
    expect(fmt.durBig(3_600)).toBe("3.60s")
  })

  test("hours and percentages", () => {
    expect(fmt.hours(3_600_000)).toBe("1.00h")
    expect(fmt.hours(12.5 * 3_600_000)).toBe("12.5h")
    expect(fmt.hours(250 * 3_600_000)).toBe("250h")
    expect(fmt.pct(0.433)).toBe("43.3%")
    expect(fmt.pct(1)).toBe("100%")
    expect(fmt.pct(0.0002)).toBe("<0.1%")
    expect(fmt.pct(null)).toBe("—")
  })
})

describe("numbers and tokens", () => {
  test("integers, compact tokens and speeds", () => {
    expect(fmt.int(1234567)).toBe("1,234,567")
    expect(fmt.compact(999)).toBe("999")
    expect(fmt.compact(1234)).toBe("1.23K")
    expect(fmt.compact(12_345)).toBe("12.3K")
    expect(fmt.compact(523_456)).toBe("523K")
    expect(fmt.compact(7_310_000)).toBe("7.31M")
    expect(fmt.compact(88_000_000)).toBe("88M")
    expect(fmt.compact(6_640_000_000)).toBe("6.64B")
    expect(fmt.speed(252.4)).toBe("252 tok/s")
    expect(fmt.speed(12.34)).toBe("12.3 tok/s")
    expect(fmt.speed(0)).toBe("—")
    expect(fmt.bytes(11.9e9)).toBe("11.08 GB")
    expect(fmt.title("  hello \n world  ", 8)).toBe("hello w…")
    expect(fmt.title("", 20)).toBe("(untitled session)")
  })
})

describe("timezone-aware timestamps", () => {
  // 2026-12-24T15:06:30Z
  const ts = Date.UTC(2026, 11, 24, 15, 6, 30)

  test("UTC offset zero reads UTC wall clock", () => {
    fmt.setTz(0)
    expect(fmt.date(ts)).toBe("Dec 24, 2026")
    expect(fmt.date(ts, { year: false })).toBe("Dec 24")
    expect(fmt.dateTime(ts)).toBe("Dec 24, 2026 15:06")
    expect(fmt.dateTime(ts, { year: false, seconds: true })).toBe("Dec 24 15:06:30")
  })

  test("positive local zones shift the wall clock forward", () => {
    // UTC+1 is reported as getTimezoneOffset() = -60
    fmt.setTz(-60)
    expect(fmt.getTz()).toBe(-60)
    expect(fmt.dateTime(ts)).toBe("Dec 24, 2026 16:06")
    expect(fmt.dateTime(Date.UTC(2026, 11, 24, 23, 30), { seconds: true })).toBe("Dec 25, 2026 00:30:00")
  })

  test("parseDay round-trips local dates with the configured offset", () => {
    fmt.setTz(-60)
    const from = fmt.parseDay("2026-12-01", false)
    const to = fmt.parseDay("2026-12-24", true)
    expect(from).toBe(Date.UTC(2026, 10, 30, 23, 0, 0, 0))
    expect(to).toBe(Date.UTC(2026, 11, 24, 22, 59, 59, 999))
    expect(fmt.dayInput(from!)).toBe("2026-12-01")
    expect(fmt.dayInput(to!)).toBe("2026-12-24")
  })

  test("parseDay validates input and rejects impossible dates", () => {
    fmt.setTz(0)
    expect(fmt.parseDay("2026-02-30", false)).toBeNull()
    expect(fmt.parseDay("2026-13-01", false)).toBeNull()
    expect(fmt.parseDay("yesterday", false)).toBeNull()
    expect(fmt.parseDay("2026-2-3", false)).toBe(Date.UTC(2026, 1, 3, 0, 0, 0, 0))
    fmt.setTz(0)
  })

  test("relative times", () => {
    const now = ts + 10 * 60_000
    expect(fmt.ago(ts, now)).toBe("10m ago")
    expect(fmt.ago(ts, ts + 5_000)).toBe("just now")
    expect(fmt.ago(ts, ts + 5 * 3_600_000)).toBe("5h ago")
  })
})
