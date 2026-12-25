# GitHub Shared Views

`packages/ui/src/components/views/github/` owns reusable building blocks (import each module directly; there is no barrel) for
the Pull requests and Issues rail surfaces. Surfaces compose them; they never
call `RuntimeAPIs.github` directly except through `GitHubSurfaceShell`'s
scope/status bootstrap (stores own the fetch logic).

Issues and pull requests look the same and share almost everything here.

## Pieces

- `IssuesSurface` / `PullRequestsSurface`: the two panels. Each picks what
  shows (the list, one item, or the new-issue form) and describes its list
  with a static `GitHubListSource`: states, involvements, filters, stores.
  Selection and filters live in the stores, so they survive a remount.
- `GitHubSurfaceShell`: finds the project's repository or says why there is
  none, then renders `children({ directory, repo, github })`. The
  `RepositoryPicker` shows only when there is more than one repository.
  "Check again" re-reads both the scope and the `gh` status.
- `GitHubList` + `useGitHubList`: the whole list. Two wide collections are
  read (`open` and `closed`, 100 a page; merged pull requests come with the
  closed ones) and every state, involvement, label, text, and sort view is
  filtered from them by `githubListFiltering.ts` without a request. GitHub is
  searched only when nothing loaded matches and more could be loaded, when an
  involvement cannot be proved from the rows (`mentioned`, or an unknown
  viewer), or from "Search all on GitHub". Its results and errors sit under
  the local rows and never replace them. Data older than 30 s is re-read on
  opening and on window focus. `#123` offers to open that number.
- Hosts pass `headerActionsSlot` (null while hidden) and
  `headerActionsPresentation`: Refresh and New issue portal into the host's
  header while the list shows.
- `GitHubDetailParts`: what both detail pages are made of: the page frame,
  confirm buttons, split actions, More menu, title and description editors,
  comments, and the comment composer. `issues/IssueDetail.tsx` and
  `pulls/PullDetail.tsx` read their own store entries and only arrange these.
- `GitHubDetailScaffold`: the drawn pieces under them (glyphs, chips,
  sections, comment cards, bodies). `GitHubRichBody` renders GitHub's own
  HTML after sanitizing it; without it the markdown is used.
- `GitHubRow`, `GitHubListPrimitives`, `GitHubUnavailableState`,
  `GitHubMetaPickers`: rows, small list states, reasons with the command that
  fixes them, and label/assignee pickers.
- `githubPermissions.ts` with `issues/issueLogic.ts` and `pulls/pullLogic.ts`:
  pure rules. `viewerAccess` says what the viewer may do; each gate answers
  `{ allowed, reason }`, and a refused action is disabled with that reason.
  When permissions could not be read nothing is disabled and GitHub's answer
  is shown.
- `agent/`: `useStartIssueSession` (a draft in this checkout or a new
  worktree, never sent), `GitHubLinkPicker` (the composer's link dialog; only
  this project's repositories can be named), `githubLink.ts`.

A draft comment is kept in the pending-review store until it is posted.
Bot comments collapse behind one button. Phones pass `hideFilesTab`, which
moves the review button from the Code tab to the comments.

## No nested cards

Detail views never nest bordered boxes: `FileCard` keeps its single outer
border while the diff wrapper is borderless; inside the diff, review threads
and pending comments render as the only bordered annotation cards under
their line (plus the inline draft box), and threads whose line left the diff
collect in one Other conversations block — never a second flat thread list
below the file. Checks/status rows are flat hover rows
(`rounded-md px-2 py-2 hover`); review/checkout render as flat sections or
header-menu items; the only bordered cards are comment cards placed
directly on the tab background.

## Narrow widths

Surfaces stack list → detail: detail opens in place with a back control
in the header, sharing the panel width with other rail surfaces.
Toolbars wrap (`flex-wrap`) for 320–420px rails. Capacitor/mobile reuse the
same stack; desktop keeps the single-column rail layout.

## Invariants

- A failed fetch never renders as empty: shell and list/detail paths prefer
  `GitHubUnavailableState` or a saved-results notice over empty lists.
- The surfaces stay out of the eager startup graph: `ContextPanel` and the
  mobile drawer load `PullRequestsSurface` / `IssuesSurface` lazily, and
  callers outside this folder hand off a PR selection through
  `openPullRequestInSurface.ts`, never by importing the surface module (PR
  file review reaches `@pierre/diffs` → Shiki, ~1.2 MB raw).
- Theme tokens only; no hardcoded colors. Buttons use shared variants.
- Copy follows locale precedent (inline Sentence-case strings, `aria-label`
  on icon-only controls).

## API contract

List endpoints `GET /api/github/pulls` and `GET /api/github/issues` accept
`perPage` (integer 1..100, default 30; invalid values are 400s) so surfaces
can fetch one wide list and filter locally. `state=all` returns every state
on both the REST and search paths (pulls search: `merged` adds `is:merged`,
`closed` keeps `state:closed`, `all` omits the state qualifier). List
summaries carry `labels`, `assignees`, `requestedReviewers`,
`draft`, and `mergedAt` (from
`pull_request.merged_at` on search results) with no body text; full bodies
arrive via the detail endpoints. Detail/comment payloads additionally carry
`bodyHtml` (GitHub's rendered `bodyHTML`: PR description, conversation
comments, reviews, review-thread comments, issue body, issue comments) with
signed image URLs that expire ~5 min after render — well above the 15 s
server detail TTL and the uncached comment reads — so the UI prefers `html`
and falls back to markdown (older cache, optimistic post) without ever
showing literal `<img>` tags.

## Code tab

`pulls/PullFilesTab.tsx` draws a sticky line of totals over one `FileCard`
(`pulls/PullFileReview.tsx`) per file; `pulls/pullFilesLogic.ts` holds the
pure rules (status marks, grouping by folder, which files start open).

- The file list sits beside the diffs from the `@4xl` container width, as tall
  as the scroll area (`100cqh`), and behind the "Files" button below it. It
  owns its filter text, so typing draws no diff.
- A card's diff comes from GitHub's patch through `fileDiffFromPatch`, so its
  line numbers are the file's own. Conversations and unsent comments are
  annotations under their line; a conversation whose line left the diff is
  listed under Other conversations.
- A card uses `overflow-clip`: `overflow-hidden` would make it the scroll
  container and its sticky header would leave its place.
- The first files start open. A file with more than 800 changed lines waits
  behind "Load diff"; one without a patch links to GitHub.
- Viewed marks (`stores/github/useGitHubViewedFilesStore.ts`) are kept on this
  device for the 50 pull requests marked last, and hold only for the commit
  they were made at.

## Git-surface create pull request

The Git view composes this directory's primitives below its unified header
(`git/GitPrSection.tsx`, form in `git/CreatePullRequestForm.tsx`, pure
decisions plus the in-memory collapse drafts in
`git/createPullRequestLogic.ts`). It renders nothing unless a directory,
branch, and selected GitHub repo exist, nothing on the default branch
(`skippedDefaultBranch`), and nothing until pr-status has fetched — the
same gating as before.

- No-PR state is collapsed by default: a compact row (PR icon, "No pull
  request for" + the head branch in a mono pill, an xs "Create pull
  request" button) that expands the form. The expanded form has a close
  (x) control (`aria-label` "Cancel") that collapses it. Typed
  title/body/base/mode survive collapse in the in-memory draft store keyed
  `${directory}\n${branch}` and clear after a successful create.
- The expanded form matches the detail header/composer language: an icon +
  "New pull request" header, an `into base ← head` branches line, a base
  picker (searchable `DropdownMenu` + `Command` over the `useGitStore`
  remote branches with the default first, free-text fallback when no list
  is available), a Title input with inline errors, Write/Preview underline
  tabs (2px selection bar) with an auto-growing description capped ~320px
  and `GitHubMarkdownBody` preview, an info no-upstream push-first notice,
  and a right-aligned split primary button (ready/draft radio menu like the
  merge-method menu, `Pushing…`/`Creating…` busy labels, Ctrl/⌘+Enter to
  submit). Push/create failures render as an inline error alert; success
  keeps the toast.
- The base defaults to the repo default branch. The scope entry's `parent`
  carries only `{ owner, repo }` (no parent default branch), so forks fall
  back to their own default until the server enriches it.
- The existing-PR state is a compact PR-style row (`GitHubStateGlyph` +
  `#N` + truncated title + `GitHubChecksGlyph` + ghost xs Open) that opens
  the PR via `openPullRequestInSurface`; the whole row is clickable with
  the merged/closed/draft/checks-failing/open aria-label.
- There is no title/body generation: the app never had a model-backed
description endpoint, so the form offers no Generate action and drafts are
typed by hand.
