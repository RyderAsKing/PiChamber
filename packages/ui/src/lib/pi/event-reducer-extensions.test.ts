import { describe, expect, test } from "bun:test"
import {
  applyPiEvent,
  createReducerState,
  dismissExtensionDialog,
  hydrateSessionFromDetail,
  projectSession,
} from "./event-reducer"
import { isPiEvent } from "./protocol"
import type { PiSessionEvent } from "./protocol"
import { mergeHydratedSession } from "@/sync/pi-session-store-helpers"

const baseEvent = <T extends PiSessionEvent["name"]>(
  name: T,
  sequence: number,
  payload: Extract<PiSessionEvent, { name: T }>["payload"],
  sessionId = "sess-1",
  directory = "/work",
): Extract<PiSessionEvent, { name: T }> => ({
  protocolVersion: 1,
  kind: "event",
  name,
  sequence,
  sessionId,
  directory,
  payload,
} as Extract<PiSessionEvent, { name: T }>)

describe("extension event protocol", () => {
  test("guards accept every extension event kind", () => {
    const events: PiSessionEvent[] = [
      baseEvent("extension.entry", 1, { id: "e1", customType: "pichamber.card", data: {}, createdAt: 1 }),
      baseEvent("extension.message", 2, { id: "cm1", customType: "x", text: "hi", createdAt: 2 }),
      baseEvent("extension.notify", 3, { message: "done", level: "info" }),
      baseEvent("extension.catalog", 4, { providers: true }),
      baseEvent("extension.editor", 5, { text: "draft" }),
      baseEvent("extension.title", 6, { title: "Mode" }),
      baseEvent("extension.status", 7, { key: "k", text: "v" }),
      baseEvent("extension.widget", 8, { key: "w", lines: ["a"] }),
      baseEvent("extension.dialog", 9, { requestId: "r1", method: "confirm", title: "T" }),
      baseEvent("extension.dialog.dismiss", 10, { requestId: "r1", reason: "answered" }),
      baseEvent("extension.working", 13, { message: "thinking", visible: true }),
      baseEvent("extension.editor.track", 14, { enabled: true }),
      baseEvent("extension.error", 15, { source: "/ext.ts", message: "boom" }),
      baseEvent("session.tree.updated", 16, {}),
      baseEvent("extension.control", 17, { id: "mode", removed: true }),
    ]
    for (const event of events) expect(isPiEvent(event)).toBe(true)
  })
})

describe("extension event reduction", () => {
  test("appends extension entries and messages as extension-role items in order", () => {
    let state = applyPiEvent(createReducerState(), baseEvent("extension.entry", 1, {
      id: "entry-1",
      customType: "pichamber.ui",
      data: { component: "progress" },
      createdAt: 100,
    })).state
    state = applyPiEvent(state, baseEvent("extension.message", 2, {
      id: "custom-1",
      customType: "my-ext",
      text: "note",
      details: { a: 1 },
      createdAt: 200,
    })).state

    const projection = projectSession(state.bySession.get("sess-1")!)
    expect(projection.messages.map((message) => message.role)).toEqual(["extension", "extension"])
    const [first, second] = projection.messages
    expect(first?.id).toBe("entry-1")
    expect(first?.customType).toBe("pichamber.ui")
    expect(first?.data).toEqual({ component: "progress" })
    expect(second?.id).toBe("custom-1")
    expect(second?.text).toBe("note")
    expect(second?.details).toEqual({ a: 1 })
  })

  test("tracks status and widget set/clear semantics per key", () => {
    let state = applyPiEvent(createReducerState(), baseEvent("extension.status", 1, { key: "a", text: "one" })).state
    state = applyPiEvent(state, baseEvent("extension.status", 2, { key: "b", text: "two" })).state
    state = applyPiEvent(state, baseEvent("extension.status", 3, { key: "a" })).state
    const session = state.bySession.get("sess-1")!
    expect([...session.extensionStatuses.entries()]).toEqual([["b", "two"]])

    state = applyPiEvent(state, baseEvent("extension.widget", 4, { key: "todo", lines: ["x"], placement: "belowEditor" })).state
    state = applyPiEvent(state, baseEvent("extension.widget", 5, { key: "gone", lines: ["y"] })).state
    state = applyPiEvent(state, baseEvent("extension.widget", 6, { key: "gone" })).state
    expect([...state.bySession.get("sess-1")!.extensionWidgets.entries()].map(([key, value]) => [key, value.placement])).toEqual([
      ["todo", "belowEditor"],
    ])
  })

  test("tracks catalog, tree, editor, and window-title state", () => {
    let state = applyPiEvent(createReducerState(), baseEvent("extension.catalog", 1, { commands: true })).state
    state = applyPiEvent(state, baseEvent("session.tree.updated", 2, {})).state
    state = applyPiEvent(state, baseEvent("extension.editor", 3, { text: "replacement" })).state
    state = applyPiEvent(state, baseEvent("extension.title", 4, { title: "Plan mode" })).state
    let session = state.bySession.get("sess-1")!
    expect(session.extensionCatalogRevision).toBe(1)
    expect(session.sessionTreeRevision).toBe(1)
    expect(session.extensionEditor).toEqual({ text: "replacement", mode: "set", sequence: 3 })
    expect(session.extensionTitle).toBe("Plan mode")

    state = applyPiEvent(state, baseEvent("extension.title", 5, {})).state
    session = state.bySession.get("sess-1")!
    expect(session.extensionTitle).toBe(undefined)
  })

  test("tracks extension editor set and paste ordering with missing mode defaulting to set", () => {
    let state = applyPiEvent(createReducerState(), baseEvent("extension.editor", 1, { text: "first text" })).state
    let session = state.bySession.get("sess-1")!
    expect(session.extensionEditor).toEqual({ text: "first text", mode: "set", sequence: 1 })
    expect(session.extensionEditorOps).toEqual([{ text: "first text", mode: "set", sequence: 1 }])

    // Consecutive pastes accumulate in the pending ops queue
    state = applyPiEvent(state, baseEvent("extension.editor", 2, { text: " pasted 1", mode: "paste" })).state
    state = applyPiEvent(state, baseEvent("extension.editor", 3, { text: " pasted 2", mode: "paste" })).state
    session = state.bySession.get("sess-1")!
    expect(session.extensionEditor).toEqual({ text: " pasted 2", mode: "paste", sequence: 3 })
    expect(session.extensionEditorOps).toEqual([
      { text: "first text", mode: "set", sequence: 1 },
      { text: " pasted 1", mode: "paste", sequence: 2 },
      { text: " pasted 2", mode: "paste", sequence: 3 },
    ])

    // A subsequent 'set' operation replaces prior pending ops
    state = applyPiEvent(state, baseEvent("extension.editor", 4, { text: "brand new set", mode: "set" })).state
    session = state.bySession.get("sess-1")!
    expect(session.extensionEditor).toEqual({ text: "brand new set", mode: "set", sequence: 4 })
    expect(session.extensionEditorOps).toEqual([
      { text: "brand new set", mode: "set", sequence: 4 },
    ])
  })

  test("queues dialogs by requestId without stacking replays", () => {
    let state = applyPiEvent(createReducerState(), baseEvent("extension.dialog", 1, {
      requestId: "r1",
      method: "select",
      title: "Pick",
      options: ["A", "B"],
    })).state
    state = applyPiEvent(state, baseEvent("extension.dialog", 1, {
      requestId: "r1",
      method: "select",
      title: "Pick",
      options: ["A", "B"],
    })).state
    // A lower-sequence replay is dropped entirely.
    state = applyPiEvent(state, baseEvent("extension.dialog", 2, {
      requestId: "r2",
      method: "confirm",
      title: "Sure?",
    })).state
    const session = state.bySession.get("sess-1")!
    expect(session.extensionDialogs.map((dialog) => dialog.requestId)).toEqual(["r1", "r2"])

    state = applyPiEvent(state, baseEvent("extension.dialog.dismiss", 3, {
      requestId: "r1",
      reason: "timeout",
    })).state
    expect(state.bySession.get("sess-1")?.extensionDialogs.map((dialog) => dialog.requestId)).toEqual(["r2"])

    const dismissed = dismissExtensionDialog(state, "sess-1", "r2")
    expect(dismissed.bySession.get("sess-1")?.extensionDialogs).toEqual([])
    expect(dismissExtensionDialog(state, "sess-1", "missing")).toBe(state)
  })

  test("bounds notice and error feeds to the newest entries", () => {
    let state = createReducerState()
    for (let index = 0; index < 55; index += 1) {
      state = applyPiEvent(state, baseEvent("extension.notify", index + 1, {
        message: `n${index}`,
        level: "info",
      })).state
    }
    state = applyPiEvent(state, baseEvent("extension.error", 56, { source: "s", message: "boom" })).state
    const session = state.bySession.get("sess-1")!
    // Notices render as chat rows, so they keep a deeper window than the
    // other bounded feeds.
    expect(session.extensionNotices).toHaveLength(50)
    expect(session.extensionNotices.at(0)?.message).toBe("n5")
    expect(session.extensionNotices.at(-1)?.message).toBe("n54")
    expect(session.extensionErrors).toHaveLength(1)
  })
})

describe("composer controls", () => {
  const mode = (value: string) => ({
    id: "mode",
    kind: "cycle" as const,
    label: "Mode",
    value,
    options: [
      { value: "economy", label: "Economy", command: "economy" },
      { value: "balance", label: "Balance", command: "balance" },
    ],
  })
  const plan = { id: "plan", kind: "toggle" as const, label: "Plan", value: false, command: "plan" }
  const snapshot = (sequence: number, extra: Record<string, unknown>) => baseEvent("session.snapshot", sequence, {
    snapshot: {
      sessionId: "sess-1",
      directory: "/work",
      isStreaming: false,
      lifecycle: "idle",
      queue: { steering: 0, followUp: 0 },
      lastSequence: sequence,
      ...extra,
    },
  } as never)
  const ids = (state: ReturnType<typeof createReducerState>) => [...(state.bySession.get("sess-1")!.extensionControls?.values() ?? [])]

  test("an event sets, replaces, and removes a control by id", () => {
    let state = applyPiEvent(createReducerState(), baseEvent("extension.control", 1, { control: mode("economy") })).state
    state = applyPiEvent(state, baseEvent("extension.control", 2, { control: plan })).state
    state = applyPiEvent(state, baseEvent("extension.control", 3, { control: mode("balance") })).state
    expect(ids(state).map((control) => [control.id, "value" in control ? control.value : null])).toEqual([
      ["mode", "balance"],
      ["plan", false],
    ])
    state = applyPiEvent(state, baseEvent("extension.control", 4, { id: "plan", removed: true })).state
    state = applyPiEvent(state, baseEvent("extension.control", 5, { id: "never-there", removed: true })).state
    expect(ids(state).map((control) => control.id)).toEqual(["mode"])
  })

  test("a snapshot list is the whole set, and a snapshot without one keeps the controls", () => {
    let state = applyPiEvent(createReducerState(), baseEvent("extension.control", 1, { control: plan })).state
    state = applyPiEvent(state, snapshot(2, { extensionControls: [mode("economy")] })).state
    expect(ids(state).map((control) => control.id)).toEqual(["mode"])
    state = applyPiEvent(state, snapshot(3, {})).state
    expect(ids(state).map((control) => control.id)).toEqual(["mode"])
    state = applyPiEvent(state, snapshot(4, { extensionControls: [] })).state
    expect(ids(state)).toEqual([])
  })
})

describe("extension panels", () => {
  const snapshot = (sequence: number, extra: Record<string, unknown>) => baseEvent("session.snapshot", sequence, {
    snapshot: {
      sessionId: "sess-1",
      directory: "/work",
      isStreaming: false,
      lifecycle: "idle",
      queue: { steering: 0, followUp: 0 },
      lastSequence: sequence,
      ...extra,
    },
  } as never)
  const crew = (count: number) => ({
    id: "crew",
    title: "Crew",
    count,
    body: { blocks: [{ component: "items", props: { items: [{ id: "run-1", title: "scout" }] } }] },
  })
  const panels = (state: ReturnType<typeof createReducerState>) => [...(state.bySession.get("sess-1")!.extensionPanels?.values() ?? [])]

  test("an event sets, replaces, and removes a panel by id", () => {
    let state = applyPiEvent(createReducerState(), baseEvent("extension.panel", 1, { panel: crew(2) })).state
    state = applyPiEvent(state, baseEvent("extension.panel", 2, { panel: { id: "deploys", title: "Deploys" } })).state
    state = applyPiEvent(state, baseEvent("extension.panel", 3, { panel: crew(0) })).state
    expect(panels(state).map((panel) => [panel.id, panel.count ?? null])).toEqual([["crew", 0], ["deploys", null]])
    expect(panels(state)[0]?.blocks[0]).toMatchObject({ component: "items", layout: "list" })
    state = applyPiEvent(state, baseEvent("extension.panel", 4, { id: "deploys", removed: true })).state
    state = applyPiEvent(state, baseEvent("extension.panel", 5, { id: "never-there", removed: true })).state
    expect(panels(state).map((panel) => panel.id)).toEqual(["crew"])
  })

  test("a header-only update keeps the blocks this client has, by reference", () => {
    let state = applyPiEvent(createReducerState(), baseEvent("extension.panel", 1, { panel: crew(2) })).state
    const blocks = panels(state)[0]?.blocks
    state = applyPiEvent(state, baseEvent("extension.panel", 2, { panel: { id: "crew", title: "Crew", count: 1, attention: "warning" }, keepBody: true } as never)).state
    expect(panels(state)[0]).toMatchObject({ count: 1, attention: "warning" })
    expect(panels(state)[0]?.blocks).toBe(blocks)
  })

  test("an HTML panel keeps its page for keepHtml and keepBody updates", () => {
    const page = "<p>Board</p>"
    let state = applyPiEvent(createReducerState(), baseEvent("extension.panel", 1, { panel: { id: "board", title: "Board", body: { html: page, data: { n: 1 } } } })).state
    expect(panels(state)[0]).toMatchObject({ html: page, data: { n: 1 }, blocks: [] })
    state = applyPiEvent(state, baseEvent("extension.panel", 2, { panel: { id: "board", title: "Board", body: { data: { n: 2 } } }, keepHtml: true } as never)).state
    expect(panels(state)[0]).toMatchObject({ html: page, data: { n: 2 } })
    state = applyPiEvent(state, baseEvent("extension.panel", 3, { panel: { id: "board", title: "Board", count: 4 }, keepBody: true } as never)).state
    expect(panels(state)[0]).toMatchObject({ html: page, data: { n: 2 }, count: 4 })
    // Data for a page this client never got is dropped until the next snapshot.
    state = applyPiEvent(state, baseEvent("extension.panel", 4, { panel: { id: "other", title: "Other", body: { data: 1 } }, keepHtml: true } as never)).state
    expect(panels(state).map((panel) => panel.id)).toEqual(["board"])
  })

  test("a panel without a valid id or title is ignored", () => {
    let state = applyPiEvent(createReducerState(), baseEvent("extension.panel", 1, { panel: { id: "Bad Id", title: "X" } })).state
    state = applyPiEvent(state, baseEvent("extension.panel", 2, { panel: { id: "ok", title: "" } })).state
    expect(panels(state)).toEqual([])
  })

  test("a snapshot list is the whole set, and a snapshot without one keeps the panels", () => {
    let state = applyPiEvent(createReducerState(), baseEvent("extension.panel", 1, { panel: { id: "deploys", title: "Deploys" } })).state
    state = applyPiEvent(state, snapshot(2, { extensionPanels: [crew(1)] })).state
    expect(panels(state).map((panel) => panel.id)).toEqual(["crew"])
    state = applyPiEvent(state, snapshot(3, {})).state
    expect(panels(state).map((panel) => panel.id)).toEqual(["crew"])
    state = applyPiEvent(state, snapshot(4, { extensionPanels: [] })).state
    expect(panels(state)).toEqual([])
  })
})

describe("snapshot extension state", () => {
  test("restores live status, widget, and dialog state from a snapshot", () => {
    let state = createReducerState()
    // Simulate snapshot arriving with extension live state for reconnect
    state = applyPiEvent(state, baseEvent("session.snapshot", 10, {
      snapshot: {
        sessionId: "sess-1",
        directory: "/work",
        isStreaming: false,
        lifecycle: "idle",
        queue: { steering: 0, followUp: 0 },
        lastSequence: 10,
        extensionStatuses: [{ key: "a", text: "one" }, { key: "b", text: "two" }],
        extensionWidgets: [{ key: "w", lines: ["hello"], placement: "aboveEditor" }],
        extensionDialogs: [{ requestId: "r1", method: "confirm", title: "Sure?", message: "confirm?" }],
        extensionTitle: "Build mode",
      },
    } as never)).state
    const session = state.bySession.get("sess-1")!
    expect([...session.extensionStatuses.entries()]).toEqual([["a", "one"], ["b", "two"]])
    expect([...session.extensionWidgets.entries()].map(([key, value]) => [key, value.lines])).toEqual([["w", ["hello"]]])
    expect(session.extensionDialogs.map((dialog) => dialog.requestId)).toEqual(["r1"])
    expect(session.extensionTitle).toBe("Build mode")

    state = applyPiEvent(state, baseEvent("session.snapshot", 11, {
      snapshot: {
        sessionId: "sess-1",
        directory: "/work",
        isStreaming: false,
        lifecycle: "idle",
        queue: { steering: 0, followUp: 0 },
        lastSequence: 11,
        extensionDialogs: [],
      },
    } as never)).state
    expect(state.bySession.get("sess-1")!.extensionDialogs).toEqual([])
    expect(state.bySession.get("sess-1")!.extensionTitle).toBe(undefined)

    // Later delta should merge without wiping snapshot state
    state = applyPiEvent(state, baseEvent("extension.status", 12, { key: "c", text: "three" })).state
    expect([...state.bySession.get("sess-1")!.extensionStatuses.keys()].sort()).toEqual(["a", "b", "c"])
  })
})

describe("snapshot dialogs", () => {
  test("a snapshot replays pending form dialogs", () => {
    let state = createReducerState()
    state = applyPiEvent(state, baseEvent("session.snapshot", 20, {
      snapshot: {
        sessionId: "sess-1",
        directory: "/work",
        isStreaming: false,
        lifecycle: "idle",
        queue: { steering: 0, followUp: 0 },
        lastSequence: 20,
        extensionDialogs: [{
          requestId: "form-1",
          method: "form",
          title: "Spawn agent",
          fields: [
            { id: "name", label: "Name", type: "text", required: true },
            { id: "level", label: "Level", type: "select", options: ["low", "high"] },
          ],
        }],
      },
    } as never)).state
    const session = state.bySession.get("sess-1")!
    expect(session.extensionDialogs[0]?.method).toBe("form")
    expect(session.extensionDialogs[0]?.fields).toHaveLength(2)
  })
})

describe("hydrateSessionFromDetail with extension content", () => {
  test("restores extension-role messages from a snapshot", () => {
    const { state, session } = hydrateSessionFromDetail({
      session: { id: "sess-1", directory: "/work" },
      lastSequence: 7,
      extensionStatuses: [{ key: "mode", text: "mode:economy/xhigh" }],
      extensionWidgets: [{ key: "todo", lines: ["one"], placement: "belowEditor" }],
      extensionDialogs: [{ requestId: "r1", method: "confirm", title: "Continue?" }],
      extensionTitle: "Economy mode",
      messages: [
        {
          message: {
            id: "e1",
            role: "extension",
            customType: "pichamber.ui",
            createdAt: 10,
            data: { component: "kv", props: { rows: [] } },
          },
          parts: [],
        },
        {
          message: {
            id: "cm1",
            role: "extension",
            customType: "my-ext",
            createdAt: 20,
            text: "inline note",
            details: { ok: true },
          },
          parts: [],
        },
      ],
    })
    expect(session.lastSequence).toBe(7)
    expect([...session.extensionStatuses.entries()]).toEqual([["mode", "mode:economy/xhigh"]])
    expect(session.extensionWidgets.get("todo")).toEqual({ lines: ["one"], placement: "belowEditor" })
    expect(session.extensionDialogs.map((dialog) => dialog.requestId)).toEqual(["r1"])
    expect(session.extensionTitle).toBe("Economy mode")
    const projection = projectSession(state.bySession.get("sess-1")!)
    expect(projection.messages.map((message) => message.id)).toEqual(["e1", "cm1"])
    const [entry, message] = projection.messages
    expect(entry?.role).toBe("extension")
    expect(entry?.customType).toBe("pichamber.ui")
    expect(entry?.data).toEqual({ component: "kv", props: { rows: [] } })
    expect(message?.role).toBe("extension")
    expect(message?.text).toBe("inline note")
    expect(message?.details).toEqual({ ok: true })
  })

  test("tracks extension.working message and visibility state with full replacement semantics", () => {
    let state = applyPiEvent(createReducerState(), baseEvent("extension.working", 1, {
      message: "Analyzing code...",
      visible: true,
    })).state
    let session = state.bySession.get("sess-1")!
    expect(session.extensionWorking).toEqual({ message: "Analyzing code...", visible: true })

    // Daemon publishes full working state; sending { visible: true } replaces and clears previous message
    state = applyPiEvent(state, baseEvent("extension.working", 2, { visible: true })).state
    session = state.bySession.get("sess-1")!
    expect(session.extensionWorking).toEqual({ visible: true })

    // Setting new message without visible clears visible
    state = applyPiEvent(state, baseEvent("extension.working", 3, { message: "Running tests..." })).state
    session = state.bySession.get("sess-1")!
    expect(session.extensionWorking).toEqual({ message: "Running tests..." })

    // Setting empty message clears message, omitting visible clears visible -> delete extensionWorking
    state = applyPiEvent(state, baseEvent("extension.working", 4, { message: "" })).state
    session = state.bySession.get("sess-1")!
    expect(session.extensionWorking).toBeUndefined()

    // Explicit empty object clears extensionWorking
    state = applyPiEvent(state, baseEvent("extension.working", 5, { message: "Busy", visible: true })).state
    expect(state.bySession.get("sess-1")!.extensionWorking).toEqual({ message: "Busy", visible: true })
    state = applyPiEvent(state, baseEvent("extension.working", 6, {})).state
    expect(state.bySession.get("sess-1")!.extensionWorking).toBeUndefined()
  })

  test("restores extensionWorking from snapshot and detail hydration", () => {
    let state = createReducerState()
    state = applyPiEvent(state, baseEvent("session.snapshot", 1, {
      snapshot: {
        sessionId: "sess-1",
        directory: "/work",
        isStreaming: false,
        lifecycle: "idle",
        queue: { steering: 0, followUp: 0 },
        lastSequence: 1,
        extensionWorking: { message: "Indexing...", visible: true },
      },
    } as never)).state
    expect(state.bySession.get("sess-1")!.extensionWorking).toEqual({ message: "Indexing...", visible: true })

    const { session } = hydrateSessionFromDetail({
      session: { id: "sess-2", directory: "/work" },
      lastSequence: 5,
      messages: [],
      extensionWorking: { message: "Executing command...", visible: false },
    })
    expect(session.extensionWorking).toEqual({ message: "Executing command...", visible: false })
  })

  test("tracks extensionDraftTracked via extension.editor.track event, snapshot, and detail hydration", () => {
    let state = applyPiEvent(createReducerState(), baseEvent("extension.editor.track", 1, {
      enabled: true,
    })).state
    const session = state.bySession.get("sess-1")!
    expect(session.extensionDraftTracked).toBe(true)

    // enabled: false (daemon cleared the session's extension state) stops sync
    const disabled = applyPiEvent(state, baseEvent("extension.editor.track", 2, {
      enabled: false,
    })).state
    expect(disabled.bySession.get("sess-1")!.extensionDraftTracked).toBeUndefined()

    // Snapshot with extensionDraftTracked = true
    state = applyPiEvent(state, baseEvent("session.snapshot", 2, {
      snapshot: {
        sessionId: "sess-1",
        directory: "/work",
        isStreaming: false,
        lifecycle: "idle",
        queue: { steering: 0, followUp: 0 },
        lastSequence: 2,
        extensionDraftTracked: true,
      },
    } as never)).state
    expect(state.bySession.get("sess-1")!.extensionDraftTracked).toBe(true)

    // Snapshot without extensionDraftTracked clears it
    state = applyPiEvent(state, baseEvent("session.snapshot", 3, {
      snapshot: {
        sessionId: "sess-1",
        directory: "/work",
        isStreaming: false,
        lifecycle: "idle",
        queue: { steering: 0, followUp: 0 },
        lastSequence: 3,
      },
    } as never)).state
    expect(state.bySession.get("sess-1")!.extensionDraftTracked).toBeUndefined()

    // Hydration from detail
    const { session: hydratedSession } = hydrateSessionFromDetail({
      session: { id: "sess-3", directory: "/work" },
      lastSequence: 1,
      messages: [],
      extensionDraftTracked: true,
    })
    expect(hydratedSession.extensionDraftTracked).toBe(true)
  })
})


describe("extension notice live feed", () => {
  test("live notify appends entries with client identity", () => {
    const before = Date.now()
    const state = applyPiEvent(createReducerState(), baseEvent("extension.notify", 1, {
      message: "deployed",
      level: "info",
    })).state
    const [notice] = state.bySession.get("sess-1")!.extensionNotices
    expect(notice?.id.length).toBeGreaterThan(0)
    expect(notice?.message).toBe("deployed")
    expect(notice?.level).toBe("info")
    expect(notice?.createdAt).toBeGreaterThanOrEqual(before)
  })

  test("adopts the daemon id and clock when present", () => {
    const state = applyPiEvent(createReducerState(), baseEvent("extension.notify", 1, {
      id: "notice-sess-1-7",
      message: "deployed",
      level: "warning",
      createdAt: 1_700_000_000_000,
    })).state
    const [notice] = state.bySession.get("sess-1")!.extensionNotices
    expect(notice?.id).toBe("notice-sess-1-7")
    expect(notice?.level).toBe("warning")
    expect(notice?.createdAt).toBe(1_700_000_000_000)
  })

  test("falls back to the client clock for missing or non-finite timestamps", () => {
    const before = Date.now()
    let state = applyPiEvent(createReducerState(), baseEvent("extension.notify", 1, {
      message: "first",
      level: "info",
    })).state
    state = applyPiEvent(state, baseEvent("extension.notify", 2, {
      id: "notice-sess-1-2",
      message: "second",
      level: "info",
      createdAt: Number.NaN,
    } as never)).state
    const notices = state.bySession.get("sess-1")!.extensionNotices
    expect(notices).toHaveLength(2)
    expect(notices[0]?.createdAt).toBeGreaterThanOrEqual(before)
    expect(notices[1]?.createdAt).toBeGreaterThanOrEqual(before)
  })

  test("a replayed daemon id is a no-op that keeps every reference", () => {
    const state = applyPiEvent(createReducerState(), baseEvent("extension.notify", 1, {
      id: "notice-sess-1-1",
      message: "deployed",
      level: "info",
      createdAt: 1_700_000_000_000,
    })).state
    const before = state.bySession.get("sess-1")!
    const result = applyPiEvent(state, baseEvent("extension.notify", 2, {
      id: "notice-sess-1-1",
      message: "deployed again",
      level: "error",
      createdAt: 1_700_000_000_001,
    }))
    expect(result.didApply).toBe(true)
    expect(result.state.lastSequence.get("sess-1")).toBe(2)
    // No duplication and no new references: the live rows are untouched.
    expect(result.state.bySession).toBe(state.bySession)
    expect(result.state.bySession.get("sess-1")).toBe(before)
    expect(result.state.bySession.get("sess-1")!.extensionNotices).toBe(before.extensionNotices)
    expect(result.state.bySession.get("sess-1")!.extensionNotices).toHaveLength(1)
  })

  test("snapshots and details never replace the live notice feed", () => {
    let state = applyPiEvent(createReducerState(), baseEvent("extension.notify", 1, {
      message: "live confirmation",
      level: "info",
    })).state
    state = applyPiEvent(state, baseEvent("session.snapshot", 2, {
      snapshot: {
        sessionId: "sess-1",
        directory: "/work",
        isStreaming: false,
        lifecycle: "idle",
        queue: { steering: 0, followUp: 0 },
        lastSequence: 2,
      },
    } as never)).state
    expect(state.bySession.get("sess-1")!.extensionNotices).toHaveLength(1)

    const fetched = hydrateSessionFromDetail({
      session: { id: "sess-1", directory: "/work" },
      lastSequence: 9,
      messages: [],
    }).session
    const existingMessage = {
      id: "u1",
      sessionId: "sess-1",
      directory: "/work",
      role: "user",
      createdAt: 10,
      text: "hi",
      thinking: "",
      streaming: false,
    }
    const resident = state.bySession.get("sess-1")!
    resident.messages = new Map([[existingMessage.id, existingMessage as never]])
    const merged = mergeHydratedSession(fetched, resident)
    expect(merged.extensionNotices).toHaveLength(1)
  })
})

describe("open requests", () => {
  test("advance the cursor without touching or creating session rows", () => {
    const start = applyPiEvent(createReducerState(), baseEvent("extension.notify", 1, { message: "ready", level: "info" })).state
    const request = { id: "o1", url: "http://localhost:3000/", attributed: true, createdAt: 1, serverNow: 1 }
    const resident = applyPiEvent(start, baseEvent("session.openUrl", 2, request))
    expect(resident.didApply).toBe(true)
    expect(resident.state.bySession).toBe(start.bySession)
    expect(resident.state.lastSequence.get("sess-1")).toBe(2)

    const missing = applyPiEvent(resident.state, baseEvent("session.openUrl", 1, request, "sess-2"))
    expect(missing.state.bySession.has("sess-2")).toBe(false)
    expect(missing.state.lastSequence.get("sess-2")).toBe(1)
  })
})
