import { describe, expect, test } from "bun:test"
import type { ProjectEntry } from "@/lib/api/types"
import type { DesktopSettings } from "@/lib/desktop"
import { createProjectIdFromPath } from "@/lib/projectId"
import { useDirectoryStore } from "./useDirectoryStore"
import { useProjectsStore } from "./useProjectsStore"

// Settings snapshots are sanitized on the way in, which derives ids from paths.
const entry = (path: string, label: string): ProjectEntry =>
  ({ id: createProjectIdFromPath(path), path, label }) as ProjectEntry

describe("useProjectsStore settings synchronization", () => {
  test("changes only the active pointer for an id-only switch", () => {
    const first = {
      id: "project-a",
      path: "/repo-a",
      label: "Repo A",
      lastOpenedAt: 100,
    } as ProjectEntry
    const second = {
      id: "project-b",
      path: "/repo-b",
      label: "Repo B",
      lastOpenedAt: 200,
    } as ProjectEntry
    const projects = [first, second]
    useProjectsStore.setState({
      projects,
      activeProjectId: first.id,
    })

    useProjectsStore.getState().setActiveProjectIdOnly(second.id)

    const state = useProjectsStore.getState()
    expect(state.activeProjectId).toBe(second.id)
    expect(state.projects).toBe(projects)
    expect(state.projects[0]).toBe(first)
    expect(state.projects[1]).toBe(second)
    expect(state.projects[1]?.lastOpenedAt).toBe(200)
  })

  test("treats a successful empty project snapshot as authoritative", () => {
    const project = { id: "project-a", path: "/repo", label: "Repo" } as ProjectEntry
    useProjectsStore.setState({
      projects: [project],
      activeProjectId: project.id,
    })

    useProjectsStore.getState().synchronizeFromSettings({ projects: [] } as DesktopSettings)

    expect(useProjectsStore.getState().projects).toEqual([])
    expect(useProjectsStore.getState().activeProjectId).toBe(null)
  })

  test("adopts the server folder order over the local one", () => {
    const first = entry("/repo-a", "Repo A")
    const second = entry("/repo-b", "Repo B")
    const third = entry("/repo-c", "Repo C")
    useProjectsStore.setState({
      projects: [first, second, third],
      activeProjectId: first.id,
    })

    // Another client reordered the folders and closed one.
    useProjectsStore.getState().synchronizeFromSettings({
      projects: [third, first],
      activeProjectId: first.id,
    } as DesktopSettings)

    expect(useProjectsStore.getState().projects.map((project) => project.id)).toEqual([third.id, first.id])
  })

  test("keeps the folder list as it is when it already matches", () => {
    const first = entry("/repo-a", "Repo A")
    const second = entry("/repo-b", "Repo B")
    useProjectsStore.getState().synchronizeFromSettings({
      projects: [second, first],
      activeProjectId: first.id,
    } as DesktopSettings)
    const projects = useProjectsStore.getState().projects

    useProjectsStore.getState().synchronizeFromSettings({
      projects: [second, first],
      activeProjectId: first.id,
    } as DesktopSettings)

    // Unchanged folders keep their identity: no unrelated re-render.
    expect(useProjectsStore.getState().projects).toBe(projects)
  })

  test("keeps the open folder when a refresh carries no active pointer", () => {
    const first = entry("/repo-a", "Repo A")
    const second = entry("/repo-b", "Repo B")
    const added = entry("/repo-c", "Repo C")
    useProjectsStore.setState({
      projects: [first, second],
      activeProjectId: second.id,
    })

    useProjectsStore.getState().synchronizeFromSettings({ projects: [added, first, second] } as DesktopSettings)

    expect(useProjectsStore.getState().activeProjectId).toBe(second.id)
  })

  test("takes the folder another client opened last only at startup, and only until one is picked here", () => {
    const [first, second, third] = [entry("/repo-a", "Repo A"), entry("/repo-b", "Repo B"), entry("/repo-c", "Repo C")]
    const store = useProjectsStore.getState()
    const open = () => useProjectsStore.getState().activeProjectId
    // Any save answers with the whole document, which names that folder too.
    const answer = (active: ProjectEntry, projects = [first, second, third]) =>
      store.synchronizeFromSettings({ projects, activeProjectId: active.id } as DesktopSettings)

    store.resetForRuntimeSwitch()
    answer(first)
    expect(open()).toBe(first.id)
    useDirectoryStore.getState().setDirectory("/repo-a/worktree")
    answer(second, [first, second])
    expect([open(), useDirectoryStore.getState().currentDirectory]).toEqual([first.id, "/repo-a/worktree"])
    answer(second, [second])
    expect(open()).toBe(second.id)

    for (const pick of [store.setActiveProject, store.setActiveProjectIdOnly]) {
      store.resetForRuntimeSwitch()
      useProjectsStore.setState({ projects: [first, second], activeProjectId: first.id })
      // The folder already shown counts as picked as well.
      pick(first.id)
      answer(third)
      expect(open()).toBe(first.id)
    }
  })

  test("clears the open folder when a refresh shows it was closed elsewhere", () => {
    const first = entry("/repo-a", "Repo A")
    const second = entry("/repo-b", "Repo B")
    useProjectsStore.setState({
      projects: [first, second],
      activeProjectId: second.id,
    })

    useProjectsStore.getState().synchronizeFromSettings({ projects: [first] } as DesktopSettings)

    expect(useProjectsStore.getState().projects.map((project) => project.id)).toEqual([first.id])
    expect(useProjectsStore.getState().activeProjectId).toBe(null)
  })

  test("reorders folders by index", () => {
    const first = entry("/repo-a", "Repo A")
    const second = entry("/repo-b", "Repo B")
    const third = entry("/repo-c", "Repo C")
    useProjectsStore.setState({
      projects: [first, second, third],
      activeProjectId: first.id,
    })

    useProjectsStore.getState().reorderProjects(2, 0)
    expect(useProjectsStore.getState().projects.map((project) => project.id)).toEqual([third.id, first.id, second.id])

    // Out-of-range and no-op moves leave the order untouched.
    useProjectsStore.getState().reorderProjects(0, 5)
    useProjectsStore.getState().reorderProjects(1, 1)
    expect(useProjectsStore.getState().projects.map((project) => project.id)).toEqual([third.id, first.id, second.id])
  })

  test("does not restore paths from the previous runtime during a switch", () => {
    const project = { id: "windows-project", path: "C:/Users/ryder/project", label: "Old host" } as ProjectEntry
    useProjectsStore.setState({
      projects: [project],
      activeProjectId: project.id,
    })

    useProjectsStore.getState().resetForRuntimeSwitch()

    expect(useProjectsStore.getState().projects).toEqual([])
    expect(useProjectsStore.getState().activeProjectId).toBe(null)
  })

  test("preserves the trailing slash for Windows drive root projects", () => {
    useProjectsStore.setState({ projects: [], activeProjectId: null })

    const added = useProjectsStore.getState().addProject("C:\\")
    expect(added?.path).toBe("C:/")

    const duplicate = useProjectsStore.getState().addProject("C:/")
    expect(duplicate?.id).toBe(added?.id)
    expect(useProjectsStore.getState().projects).toHaveLength(1)

    // Also as an older version saved it, without its slash.
    useProjectsStore.getState().synchronizeFromSettings({ projects: [{ ...added, path: "C:" }] } as DesktopSettings)
    expect(useProjectsStore.getState().projects).toMatchObject([{ id: added?.id, path: "C:/" }])
  })
})
