import { describe, expect, mock, test } from "bun:test"
import { createRequire } from "node:module"
import { aggregate } from "../src/core/aggregate.ts"
import { makeSession, specStep, specTool, specTurn } from "./helpers.ts"

const names = [
  "text",
  "box",
  "row",
  "col",
  "frame",
  "icon",
  "badge",
  "metric",
  "loader",
  "canvas",
  "chart",
  "table",
  "button",
  "iconButton",
  "tabs",
  "segmented",
  "checkbox",
  "select",
  "field",
  "progressBar",
  "spacer",
  "divider",
  "rich",
  "pill",
  "tooltip",
  "shimmer",
  "slider",
  "code",
  "switch",
  "radio",
]
const fakeUi: any = { hex: (value: string) => value }
for (const name of names) {
  fakeUi[name] = (...args: any[]) => {
    if (name === "text" || name === "shimmer" || name === "rich") {
      const props = typeof args[0] === "string" ? { text: args[0], ...(args[1] || {}), ...(args[2] || {}) } : args[0] || {}
      return { kind: name, props, children: [] }
    }
    if (name === "icon") {
      const props = typeof args[0] === "string" ? { name: args[0], ...(args[1] || {}) } : args[0] || {}
      return { kind: name, props, children: [] }
    }
    const props = args.length >= 3 ? { ...(args[0] || {}), ...(args[1] || {}) } : args[0] || {}
    const children = args.length >= 3 ? args[2] || [] : args[1] || []
    return { kind: name, props, children }
  }
}
mock.module("@opencode/ui", () => fakeUi)

const require = createRequire(import.meta.url)
const theme = require("../gui/theme.js")
const comp = require("../gui/components.js")
const charts = require("../gui/charts.js")
const sections = require("../gui/sections.js")
const liveMod = require("../gui/live.js")
const dashboard = require("../gui/dashboard.js")

function shellDataset(now: number) {
  const start = now - 60_000
  const step = specStep({ sessionId: "s1", id: "a1", created: now - 50_000 })
  return {
    sessions: [makeSession({ id: "s1", timeCreated: start, timeUpdated: now - 5_000 })],
    steps: [step],
    tools: [specTool({ sessionId: "s1", messageId: "a1", id: "t1", name: "bash", created: now - 10_000, ran: now - 10_000, status: "running" })],
    compactions: [],
    shells: [],
    turns: [specTurn("s1", 0, start, null, { endSource: "open", trigger: "user" })],
  }
}

function renderContext(now: number) {
  const ov: any = aggregate(
    shellDataset(now) as any,
    { range: { kind: "all" }, filters: { includeSubagents: true } },
    { now, options: { models: [], providers: [], efforts: [], agents: [], projects: [] } },
  )
  const colors = theme.resolveColors({ Resolve: () => "#ff8800ff" }, fakeUi)
  const received = now - 100
  const applied = liveMod.applyLive(ov, received, Date.now())
  const D: any = {
    env: { resolveColors: () => colors, Theme: { Current: () => ({ id: "test", scheme: "dark" }) }, closeDialog() {} },
    store: { state: { trendMode: "stacked", groupBy: "providers" }, setTab() {}, openSession() {} },
    colors,
    lay: { width: 1240, wide: true, mid: true, narrow: false, panel: false },
    s: { detail: null, tab: "overview" },
    ov: applied.overview,
    live: applied,
    panel: false,
  }
  return { D, ov, received, colors }
}

describe("live glow rendering", () => {
  test("a live bar adds a moving, continuous sheen clipped inside the track", () => {
    const node = comp.bar(0.25, "#ff8800ff", { live: true, key: "test-bar" })
    expect(node.props.clip).toBe(true)
    expect(node.props.help).toMatch(/Live/i)
    const glow = node.children.find((c: any) => c.props.key === "glow")
    expect(glow).toBeTruthy()
    expect(glow.props.loop).toMatch(/^slide:1\.7:[\d.]+:0:essential$/)
    expect(glow.props.pin).toEqual({ left: 0, top: 0, bottom: 0 })
    expect(glow.props.angle).toBe(90)
    expect(glow.props.gradient).toHaveLength(5)
    expect(glow.props.raise).toBe(true)
    // Static bars carry no glow.
    const plain = comp.bar(0.25, "#ff8800ff", { key: "plain" })
    expect(JSON.stringify(plain)).not.toContain("glide")
    expect(JSON.stringify(plain)).not.toContain("slide:")
  })

  test("coverage bars can glow and sections render live overviews including the session drill-down", () => {
    const now = Date.now()
    const { D } = renderContext(now)
    const cov = charts.coverageBar({ segments: [{ value: 1, color: "#ff8800ff" }], live: true, glowColor: "#ff8800ff" })
    expect(JSON.stringify(cov)).toContain("slide:1.7:")

    const overviewNodes = [
      sections.heroCards(D),
      sections.breakdownSection(D),
      sections.ttftCard(D),
      sections.generationCard(D),
      sections.shellToolsRow(D),
      sections.trendSection(D),
      sections.modelsSnapshot(D),
    ]
    const json = JSON.stringify(overviewNodes)
    expect(json).toContain("kpi-shell-bar")
    expect(json).toContain("slide:1.7:")
    expect(json).toContain("essential")

    const timeline = {
      session: { id: "s1", title: "S1" },
      total: 1,
      steps: [{ id: "a1", created: now - 50_000, model: "prov/m", toolCount: 1, toolMs: 10_000, totalMs: null, incomplete: true, live: true }],
    }
    D.s.detail = { id: "s1", loading: false, error: "", overview: D.ov, receivedAt: now - 50, timeline }
    const detailNodes = sections.sessionDetail(D)
    expect(JSON.stringify(detailNodes)).toContain("slide:1.7:")
  })

  test("the dashboard renders a loading state instead of a stale previous-session snapshot", () => {
    const now = Date.now()
    const { ov, colors } = renderContext(now)
    const oldOverview = { ...ov, range: { ...ov.range, label: "Old session" } }
    const store = {
      state: {
        phase: "ready",
        overview: oldOverview,
        overviewKey: "old-scope",
        overviewReceivedAt: now,
        loading: false,
        rangeKind: "current",
        sessionId: null,
        sessionTitle: "",
        customFrom: "",
        customTo: "",
        customFromMs: null,
        customToMs: null,
        customError: "",
        customDraftOpen: false,
        pickerOpen: false,
        pickerKind: "session",
        filters: { models: "", providers: "", efforts: "", projects: "", agents: "" },
        includeSubagents: true,
        status: null,
        source: null,
      },
      version: () => 1,
      routedSessionId: () => "ses_new",
      overviewMatchesScope: () => false,
      hasActiveFilters: () => false,
    }
    const env = {
      Theme: { Current: () => ({ id: "test", scheme: "dark" }) },
      resolveColors: () => colors,
      closeDialog() {},
      dialogShowing: () => true,
    }
    const view = { Memo: (_key: string, _version: string, build: () => any) => build() }
    const tree = dashboard.render(view, env, store, { kind: "dialog", width: 1240, directory: "", sessionId: "" })
    const json = JSON.stringify(tree)
    expect(json).toContain("Loading current session")
    expect(json).not.toContain("Old session")
  })

  test("current session header shows the session's own span instead of the database start date", () => {
    const start = Date.UTC(2026, 11, 30, 18, 48, 0)
    const end = Date.UTC(2026, 11, 30, 18, 52, 0)
    const dbStart = Date.UTC(2026, 6, 22, 11, 53, 0)
    const { colors } = renderContext(end)
    const ov: any = aggregate(
      {
        sessions: [makeSession({ id: "s1", title: "Asking which model I am", timeCreated: start, timeUpdated: end })],
            steps: [specStep({ sessionId: "s1", id: "a1", created: start + 1_000, firstToken: start + 3_000, streamed: start + 5_000, completed: end })],
        tools: [],
        compactions: [],
        shells: [],
        turns: [specTurn("s1", 0, start, end, { workStart: start + 1_000, workEnd: start + 5_001 })],
      } as any,
      { range: { kind: "current", sessionId: "s1" }, filters: { includeSubagents: true } },
      {
        now: end + 60_000,
        database: { sessions: 100, projects: 5, dataStart: dbStart, dataEnd: end, formats: ["v2"], stateRows: 0, liveEvents: 0, cacheAgeMs: 0 },
      },
    )
    ov.tzOffsetMinutes = 0
    const store = {
      state: {
        phase: "ready",
        overview: ov,
        overviewKey: "k",
        overviewReceivedAt: end + 60_000,
        loading: false,
        rangeKind: "current",
        tab: "overview",
        trendMode: "stacked",
        groupBy: "providers",
        detail: null,
        sessionId: null,
        sessionTitle: "",
        customFrom: "",
        customTo: "",
        customFromMs: null,
        customToMs: null,
        customError: "",
        customDraftOpen: false,
        pickerOpen: false,
        pickerKind: "session",
        filters: { models: "", providers: "", efforts: "", projects: "", agents: "" },
        includeSubagents: true,
        status: null,
        source: null,
      },
      version: () => 2,
      routedSessionId: () => "s1",
      overviewMatchesScope: () => true,
      hasActiveFilters: () => false,
    }
    const env = {
      Theme: { Current: () => ({ id: "test", scheme: "dark" }) },
      resolveColors: () => colors,
      closeDialog() {},
      dialogShowing: () => true,
    }
    const view = { Memo: (_key: string, _version: string, build: () => any) => build() }
    const tree = dashboard.render(view, env, store, { kind: "dialog", width: 1240, directory: "", sessionId: "" })
    const json = JSON.stringify(tree)
    expect(json).toContain("Dec 30, 2026 18:48")
    expect(json).toContain("Dec 30, 2026 18:52")
    expect(json).not.toContain("Current session · Jul 22, 2026")
  })
})
