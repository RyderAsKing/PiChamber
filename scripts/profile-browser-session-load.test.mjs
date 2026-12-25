import assert from "node:assert/strict"
import test from "node:test"

import { projectSessionLoadPerformance } from "./profile-browser-session-load.mjs"

const visible = {
  operation: "session-messages.visible",
  caller: "selected-session",
  durationMs: 17,
  outcome: "complete",
}

// The profiler sends the function to the page as source, so test it the same way.
const project = Function("events", "startedAt", `return (${projectSessionLoadPerformance})(events, startedAt)`)

test("exports only the approved diagnostic fields", () => {
  const summary = project([
    {
      ...visible,
      recordCount: 50,
      at: 1_250,
      directory: "/secret/worktree",
      sessionID: "secret-session",
      content: "secret-content",
      credentials: { apiKey: "secret-api-key" },
    },
    { ...visible, recordCount: "secret-count", at: 1_300 },
    { ...visible, operation: "secret-operation", at: 1_300 },
    { ...visible, caller: "secret-caller", at: 1_300 },
    { ...visible, outcome: "secret-outcome", at: 1_300 },
    { ...visible, durationMs: { secret: "secret-duration" }, at: 1_300 },
    { ...visible, at: "secret-time" },
  ], 1_000)

  assert.deepEqual(summary, {
    bufferAtCapacity: false,
    events: [{ ...visible, recordCount: 50, offsetMs: 250 }, { ...visible, offsetMs: 300 }],
  })
})

test("reports when the source buffer is at capacity", () => {
  assert.equal(project(Array(1000).fill({ ...visible, at: 1_000 }), 1_000).bufferAtCapacity, true)
})

test("exports no events without a valid recording time", () => {
  assert.deepEqual(project([{ ...visible, at: 1_000 }], Number.NaN).events, [])
})
