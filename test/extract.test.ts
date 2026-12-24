import { describe, expect, test } from "bun:test"
import { SETTLE_EVIDENCE_GRACE_MS, buildSessionBundle } from "../src/core/extract.ts"
import { assistantRow, idleMsg, makeSession, partRow, source, tokens, userMsg } from "./helpers.ts"

describe("buildSessionBundle — V2 normalized parts", () => {
  const s = makeSession({ id: "s1" })
  const bundle = buildSessionBundle(
    source(s, {
      messages: [userMsg("u1", 1, 0), idleMsg("i1", 10, 42_000)],
      assistants: [
        assistantRow({
          id: "a1",
          seq: 2,
          timeCreated: 1_000,
          timeFirstToken: 3_000,
          timeStreamed: 13_000,
          timeCompleted: 20_000,
          tokens: tokens({ input: 500, output: 100, reasoning: 20 }),
          variant: "high",
        }),
      ],
      parts: [
        partRow({ messageId: "a1", ordinal: 0, type: "reasoning", created: 3_000, completed: 5_000 }),
        partRow({ messageId: "a1", ordinal: 1, type: "text", created: 5_000, completed: 12_000 }),
        partRow({
          messageId: "a1",
          ordinal: 2,
          type: "tool",
          created: 12_000,
          ran: 12_500,
          completed: 40_000,
          name: "shell",
          callId: "call_1",
          status: "completed",
        }),
      ],
    }),
  )

  test("step timing and provenance", () => {
    expect(bundle.steps).toHaveLength(1)
    const step = bundle.steps[0]
    expect(step.source).toBe("v2-parts")
    expect(step.created).toBe(1_000)
    expect(step.firstToken).toBe(3_000)
    expect(step.firstTokenApprox).toBeNull()
    expect(step.streamed).toBe(13_000)
    expect(step.completed).toBe(20_000)
    expect(step.completedStale).toBe(false)
    expect(step.tokens).toEqual({ input: 500, output: 100, reasoning: 20, cacheRead: 0, cacheWrite: 0 })
    expect(step.variant).toBe("high")
    expect(step.hasReasoning).toBe(true)
    expect(step.hasTools).toBe(true)
  })

  test("tools keep their call id, start and end", () => {
    expect(bundle.tools).toHaveLength(1)
    const tool = bundle.tools[0]
    expect(tool).toMatchObject({ name: "shell", callId: "call_1", created: 12_000, ran: 12_500, completed: 40_000, status: "completed" })
    expect(tool.id).toBe("a1:2")
    expect(tool.turn).toBe(0)
  })

  test("the idle marker closes the turn and work spans cover work only", () => {
    expect(bundle.turns).toHaveLength(1)
    const turn = bundle.turns[0]
    expect(turn).toMatchObject({ start: 0, end: 42_000, endSource: "idle", outcome: "completed", trigger: "user", workStart: 1_000, workEnd: 40_000 })
    expect(bundle.steps[0].turn).toBe(0)
  })
})

describe("buildSessionBundle — stale completions", () => {
  test("completion far past every observable boundary is clamped and flagged", () => {
    const s = makeSession({ id: "s1" })
    const late = 20_000 + SETTLE_EVIDENCE_GRACE_MS + 1_000
    const bundle = buildSessionBundle(
      source(s, {
        messages: [userMsg("u1", 1, 0), idleMsg("i1", 5, late)],
        assistants: [
          assistantRow({
            id: "a1",
            seq: 2,
            timeCreated: 1_000,
            timeFirstToken: 3_000,
            timeStreamed: 13_000,
            timeCompleted: late,
          }),
        ],
        parts: [partRow({ messageId: "a1", ordinal: 0, type: "tool", created: 13_000, ran: 13_000, completed: 20_000, name: "read", status: "completed" })],
      }),
    )
    const step = bundle.steps[0]
    expect(step.completedStale).toBe(true)
    expect(step.completed).toBe(20_000)
  })

  test("completion within the grace period is preserved", () => {
    const s = makeSession({ id: "s1" })
    const normal = 20_000 + SETTLE_EVIDENCE_GRACE_MS - 1_000
    const bundle = buildSessionBundle(
      source(s, {
        messages: [userMsg("u1", 1, 0), idleMsg("i1", 5, normal)],
        assistants: [
          assistantRow({ id: "a1", seq: 2, timeCreated: 1_000, timeFirstToken: 3_000, timeStreamed: 13_000, timeCompleted: normal }),
        ],
        parts: [partRow({ messageId: "a1", ordinal: 0, type: "tool", created: 13_000, ran: 13_000, completed: 20_000, name: "read", status: "completed" })],
      }),
    )
    expect(bundle.steps[0].completedStale).toBe(false)
    expect(bundle.steps[0].completed).toBe(normal)
  })
})

describe("buildSessionBundle — older V2 embedded parts", () => {
  const s = makeSession({ id: "s-embedded" })
  const bundle = buildSessionBundle(
    source(s, {
      messages: [userMsg("u1", 1, 0), idleMsg("i1", 4, 12_000)],
      assistants: [
        assistantRow({
          id: "a1",
          seq: 2,
          timeCreated: 1_000,
          timeStreamed: 10_000,
          timeCompleted: 11_000,
          content: [
            { type: "reasoning", time: { created: 4_000, completed: 6_000 } },
            { type: "tool", id: "call_x", name: "read", state: { status: "completed" }, time: { created: 6_100, ran: 6_200, completed: 9_000 } },
          ],
        }),
      ],
      usesParts: false,
    }),
  )

  test("TTFT is approximated from the first output part", () => {
    const step = bundle.steps[0]
    expect(step.source).toBe("v2-embedded")
    expect(step.firstToken).toBeNull()
    expect(step.firstTokenApprox).toBe(4_000)
    expect(step.streamed).toBe(10_000)
    expect(step.completed).toBe(11_000)
  })

  test("embedded tools are normalized with their provider call id", () => {
    expect(bundle.tools).toHaveLength(1)
    expect(bundle.tools[0]).toMatchObject({ name: "read", callId: "call_x", created: 6_100, ran: 6_200, completed: 9_000, source: "v2-embedded" })
  })
})

describe("buildSessionBundle — turns without idle markers (legacy / older projections)", () => {
  test("inactivity gaps split turns; steps right after a prompt stay in it", () => {
    const s = makeSession({ id: "s-legacy", store: "v1" })
    const bundle = buildSessionBundle(
      source(s, {
        messages: [userMsg("u1", 0, 0), userMsg("u2", 1, 50_000)],
        assistants: [
          assistantRow({ id: "a1", seq: 0, timeCreated: 1_000, timeCompleted: 5_000 }),
          assistantRow({ id: "a2", seq: 1, timeCreated: 51_000, timeFirstToken: 53_000, timeStreamed: 60_000, timeCompleted: 61_000 }),
        ],
        legacy: true,
      }),
    )
    expect(bundle.turns).toHaveLength(2)
    expect(bundle.turns[0]).toMatchObject({ start: 0, end: 5_000, endSource: "activity", trigger: "user" })
    expect(bundle.turns[1]).toMatchObject({ start: 50_000, end: 61_000, endSource: "activity", trigger: "user" })
    expect(bundle.steps.map((x) => x.turn)).toEqual([0, 1])
    expect(bundle.steps[0].source).toBe("v1-legacy")
    expect(bundle.steps[1].firstToken).toBe(53_000)
  })

  test("a step arriving much later without a new prompt opens its own turn", () => {
    const s = makeSession({ id: "s-orphan" })
    const bundle = buildSessionBundle(
      source(s, {
        messages: [userMsg("u1", 1, 0)],
        assistants: [
          assistantRow({ id: "a1", seq: 2, timeCreated: 1_000, timeCompleted: 2_000 }),
          assistantRow({ id: "a2", seq: 3, timeCreated: 60_000, timeCompleted: 65_000 }),
        ],
      }),
    )
    expect(bundle.turns).toHaveLength(2)
    expect(bundle.turns[0]).toMatchObject({ start: 0, end: 2_000 })
    expect(bundle.turns[1]).toMatchObject({ start: 60_000, end: 65_000, trigger: "assistant" })
  })
})

describe("buildSessionBundle — compaction and shell rows", () => {
  const s = makeSession({ id: "s-rows" })
  const bundle = buildSessionBundle(
    source(s, {
      messages: [
        userMsg("u1", 1, 0),
        {
          id: "c1",
          seq: 2,
          type: "compaction",
          rowCreated: 1_000,
          rowUpdated: 4_000,
          data: { time: { created: 1_000 }, status: "completed", reason: "auto" },
        },
        {
          id: "sh1",
          seq: 3,
          type: "shell",
          rowCreated: 5_000,
          rowUpdated: 6_500,
          data: {
            time: { created: 5_000, completed: 6_500 },
            status: "completed",
            shellID: "sh_1",
            command: "ls -la",
            exit: 0,
            metadata: { background: false },
          },
        },
        idleMsg("i1", 4, 10_000),
      ],
    }),
  )

  test("compactions carry their status window and turn", () => {
    expect(bundle.compactions).toHaveLength(1)
    expect(bundle.compactions[0]).toMatchObject({ id: "c1", created: 1_000, completed: 4_000, status: "completed", reason: "auto", turn: 0 })
  })

  test("shell messages carry command and completion", () => {
    expect(bundle.shells).toHaveLength(1)
    expect(bundle.shells[0]).toMatchObject({ id: "sh1", shellId: "sh_1", command: "ls -la", created: 5_000, completed: 6_500, status: "completed", exitCode: 0, background: false, turn: 0 })
  })

  test("turn works span compaction to shell end", () => {
    expect(bundle.turns).toHaveLength(1)
    expect(bundle.turns[0]).toMatchObject({ start: 0, end: 10_000, workStart: 1_000, workEnd: 6_500 })
  })
})

describe("buildSessionBundle — message rows without parts", () => {
  test("assistant rows with no content are tagged v2-message and have no approximation", () => {
    const s = makeSession({ id: "s-msg" })
    const bundle = buildSessionBundle(
      source(s, {
        messages: [userMsg("u1", 1, 0), idleMsg("i1", 3, 9_000)],
        assistants: [assistantRow({ id: "a1", seq: 2, timeCreated: 1_000, timeFirstToken: 2_000, timeStreamed: 6_000, timeCompleted: 7_000 })],
        usesParts: false,
      }),
    )
    expect(bundle.steps[0].source).toBe("v2-message")
    expect(bundle.steps[0].firstTokenApprox).toBeNull()
    expect(bundle.steps[0].completedStale).toBe(false)
  })

  test("assistants without a created time are skipped with a warning", () => {
    const s = makeSession({ id: "s-warn" })
    const bundle = buildSessionBundle(
      source(s, {
        messages: [],
        assistants: [assistantRow({ id: "bad", timeCreated: null as any, rowCreated: Number.NaN })],
      }),
    )
    expect(bundle.steps).toHaveLength(0)
    expect(bundle.warnings.length).toBe(1)
  })
})
