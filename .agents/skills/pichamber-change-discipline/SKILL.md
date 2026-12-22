---
name: pichamber-change-discipline
description: Use when implementing, fixing, refactoring, or otherwise modifying PiChamber source code, dependencies, exports, build configuration, generated assets, package contracts, or module ownership.
---

# PiChamber Change Discipline

## Core Principle

Make the smallest complete change and validate at the narrowest level that covers the real risk.

Identify existing behavior covered by tests or callers; preserve it unless the requested change explicitly replaces it.

## Pi-native boundary

Pi owns sessions, providers, resources, prompts, skills, extensions, and the
session daemon. PiChamber owns the workspace UI, `/api/pi/*` facade, runtime
transport, authentication, server lifecycle, relay, and native shells. Keep Pi
behavior behind `piClient` and the server's Pi routes. Do not rebuild Pi
semantics in components, stores, or Electron code.

## Before Editing

1. Read the nearest `DOCUMENTATION.md` and package `README.md` when present.
2. Inspect nearby implementation and tests before introducing a pattern.
3. Load every additional project skill whose trigger matches the change.
4. Classify the highest applicable change risk below.
5. Identify affected consumers, runtimes, persisted data, and public exports.

When instructions materially conflict, stop and resolve the conflict instead of silently choosing one.

## Risk Classification

| Risk | Examples | Planning consequence |
|---|---|---|
| Local implementation | Private helper or component behavior in one package | Preserve observable behavior; validate the owning package |
| Module contract | Exported API/type or documented module invariant | Inspect consumers; update contract tests and owning docs |
| Cross-workspace contract | Shared UI/runtime/package shape consumed by multiple workspaces | Trace every actual consumer and runtime; validate across workspaces |
| Persisted or external behavior | Stored settings/data, routes, IDs, files, CLI output | Define compatibility, round-trip, failure, and conversion behavior for existing consumers |
| Platform/runtime behavior | Electron, hosted mobile, Capacitor mobile, relay, native or packaged behavior | Run the relevant runtime/build/integration validation |

Apply every matching category. Do not escalate local work into workspace-wide ritual, and do not treat a type-only export as local merely because it emits no JavaScript.

## Mandatory Rules

- Identify existing behavior covered by tests or callers; preserve it unless explicitly replaced.
- Do not add dependencies unless explicitly requested.
- Do not add compatibility paths without a concrete persisted or external consumer.
- Enforce security and correctness in core logic, not only UI controls or prompts.
- Never add, persist, or log secrets, bearer tokens, pairing data, or sensitive user content.
- Make data loss, partial failure, rollback, and fallback behavior explicit.
- Update owning documentation when module ownership, contracts, or invariants change.
- Complete the cumulative validation required by every applicable risk category.

## Engineering Preferences

- Prefer the smallest correct change; avoid drive-by refactors.
- Keep orchestration entrypoints thin and move domain logic to focused modules.
- Prefer explicit dependencies and dependency injection over hidden module coupling.
- Follow local TypeScript types; avoid `any`, blind casts, and guessed payload shapes.
- Prefer early returns and explicit branches over nested conditionals.

## Review Prompts

Before broadening a change, ask:

- Is the new abstraction reused or merely possible to reuse?
- Is the code in the package that owns the behavior?
- Does the change alter shared UI contracts across web, desktop, hosted mobile, or Capacitor mobile?
- Does it change persisted data, IDs, routes, exports, generated files, or package entrypoints?
- Can failure leave optimistic state, caches, files, or remote state stranded?

For partial or destructive flows, answer explicitly:

- What remains valid after the first failure?
- What is rolled back or cleaned up?
- What can be retried or resumed safely?
- What does the user observe?

For persisted data, require a migration only when existing stored data needs conversion. Test downgrade compatibility only when older application versions are a concrete supported consumer. "Rollback" means preserving/restoring valid state after a failed write or migration unless a broader contract explicitly says otherwise.

Do not hide a required architectural migration behind a local heuristic. Do not turn a local fix into a speculative rewrite.

## Validation Matrix

Use `package.json` scripts as the command source of truth.

| Change | Minimum validation |
|---|---|
| Executable source | Focused tests plus package-scoped type-check and lint |
| Cross-workspace/shared contract | Workspace-wide type-check and lint plus affected builds/tests |
| Added/deleted/renamed source file, export/type/entrypoint/import shape | `bun run dead-code` in addition to relevant checks |
| Persisted or external contract | Compatibility and round-trip tests plus the applicable failure/ordering cases: missing-versus-empty, malformed data, stale reads versus newer mutations, out-of-order writes, lifecycle handling for debounced writes, conversion, and failed-write/migration rollback |
| Dependency or lockfile | Workspace-wide checks and affected builds |
| Generated asset | Regeneration check plus consumer build/test |
| Docs-only or isolated config | Narrow syntax/schema/link validation; do not run unrelated full suites |
| Platform/runtime behavior | Relevant runtime build or manual/integration check; static checks are insufficient |

Use a sufficiently long timeout for broad checks. Report exactly what ran and what did not.

Choose affected builds/tests by tracing real consumers and runtime boundaries, not by running everything reflexively.

For type-only shared contracts, validate compile-time consumers. Add runtime serialization tests when the contract crosses a process, persistence, network, or untyped JavaScript boundary.

## Test Design

Each behavior is proven once, by the smallest test that would fail if it broke.

- Extend before adding. A bug fix or review finding becomes a row or assertion in the nearest existing case; write a new case when none can express it. A new test file belongs to a new module.
- Test at the module's public entry, where users or other modules meet it. Lower layers get their own cases only for logic the entry cannot reach cheaply, such as parsers and edge-heavy pure functions.
- Variants are table rows (`it.each`): settings, error codes, platforms, malformed inputs.
- Give each external system one stateful fake per test file, or a plain shared module when several files need it. The fake behaves like the real system; a case states only its situation and checks the result. `packages/web/server/lib/tailscale/tailscale.test.js` is the example.
- Mount UI components and hooks on the shared test page, `packages/ui/src/test-kit/page.tsx`: render the real component, press what a user presses, read what the page says. No hand-made DOM. When the page lacks something a test needs, add it there.
- Assert what is left behind: state, response, files, commands that changed something. Prefer observable contracts, failure handling, rollback, and operation counts.
- Never touch the real machine's PiChamber or Pi data. Web tests get a throwaway `PICHAMBER_DATA_DIR` from `packages/web/test/data-dir-setup.ts`; elsewhere, set the data folder and `HOME` to temporary ones before importing the module, since some modules read them on load.
- A test that expects a command to be refused runs it for real once the refusal breaks, and `test:gaps` breaks refusals on purpose. Point the command at made-up places first: service managers, service files, global installs, `/etc`. The web setup file above refuses these; other packages have no such guard.
- Leave to other tools: types to type-check, class names and copy to screenshots, source text to review. When a feature is removed, its tests go with it; stored data that still needs converting keeps one migration case.
- A test file longer than its source is a prompt to rework it before adding to it.
- Before deleting or rewriting tests, run `bun run test:gaps <source files> <test files>` on the old and new versions. The new version must catch every break that matters from the old one. A case listed as catching nothing extra is a candidate to read, since races and security rules are hard to break with one-line changes.
- Assert internal map shape, helper calls, or call order only when that structure/order is itself a contract.
- Keep refactor tests resilient to equivalent internal implementations.
- For behavior-preserving refactors, establish the current behavior before changing structure.

## Completion Standard

- Implement the behavior end to end, including rollback and cleanup.
- Run focused regression tests for the changed contract.
- Preserve unrelated changes encountered in shared files.
- Re-read the owning docs and update them when the implementation changed their truth.
- Do not claim runtime, relay, performance, or platform correctness from type-check/lint alone.

## Common Failure Modes

| Failure | Correction |
|---|---|
| Refactoring nearby code while fixing one bug | Keep the diff scoped unless the nearby change is required |
| Adding a helper used once | Keep direct code until reuse or composability is real |
| Swallowing an error for smoother UX | Preserve the failure signal and handle presentation separately |
| Updating a bridge without all runtimes | Load the runtime/API skill and make parity explicit |
| Running only broad checks | Run the focused tests that exercise the changed behavior |
| Running only focused checks after a shared-contract change | Add workspace-wide validation |
