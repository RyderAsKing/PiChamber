import { afterEach, describe, expect, test } from 'bun:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { TooltipProvider } from '@/components/ui/tooltip';
import type { SidebarViewMode } from '@/lib/sidebarViewMode';
import { SidebarProjectsList, type ProjectSection } from './SidebarProjectsList';
import { getTimelineBoundaries } from './timelineBuckets';
import type { SessionGroup, SessionNode } from './types';
import { SessionShelfRowContext } from './sessionShelfRowContext';
import type { ThreadsListItem } from './SidebarThreadsList';
import { getDeferredSafeStorage } from '@/stores/utils/safeStorage';

// One dataset rendered through every sidebar view: switching the view changes
// the arrangement only, and a folder or session that disappears from the data
// disappears from every view without disturbing the rest.

const noop = () => undefined;
const NOW = new Date(2026, 4, 14, 15, 0).getTime();
const HOUR = 60 * 60 * 1000;

const makeNode = (id: string, directory: string, updated: number): SessionNode => ({
  session: { id, title: `Title ${id}`, directory, time: { created: updated, updated } },
  children: [],
} as unknown as SessionNode);

const makeSection = (id: string, label: string, nodes: SessionNode[]): ProjectSection => ({
  project: { id, label, normalizedPath: `/work/${id}` },
  groups: [{
    id: `${id}-root`,
    label: 'main',
    branch: 'main',
    description: null,
    isMain: true,
    directory: `/work/${id}`,
    sessions: nodes,
  } as SessionGroup],
});

const alpha = makeSection('alpha', 'Alpha', [
  makeNode('alpha-today', '/work/alpha', NOW - HOUR),
  makeNode('alpha-old', '/work/alpha', NOW - 90 * 24 * HOUR),
]);
const beta = makeSection('beta', 'Beta', [
  makeNode('beta-yesterday', '/work/beta', NOW - 24 * HOUR),
]);
const home = makeSection('__home__', 'No folder', [
  makeNode('home-today', '~', NOW - 2 * HOUR),
]);

type RenderOptions = {
  viewMode?: SidebarViewMode;
  sections: ProjectSection[];
  selected?: ProjectSection | null;
  homeSection?: ProjectSection | null;
  collapsed?: string[];
  searching?: boolean;
  archivedShelfItems?: ThreadsListItem[];
  alwaysShowActions?: boolean;
  hideDirectoryControls?: boolean;
};

// A folder row as SessionNodeItem sees it: the shelf its menu acts on, read
// from the same context the real row reads.
const FolderRow: React.FC<{ id: string; projectId: string }> = ({ id, projectId }) => {
  const shelfSection = React.useContext(SessionShelfRowContext)?.sectionById.get(id) ?? '';
  return React.createElement('span', { 'data-session-id': id, 'data-project-id': projectId, 'data-row-shelf': shelfSection });
};

const render = ({ viewMode, sections, selected = null, homeSection = home, collapsed = [], searching = false, archivedShelfItems, alwaysShowActions = false, hideDirectoryControls = false }: RenderOptions): string => {
  const workspace = viewMode === undefined || viewMode === 'workspace';
  return renderToStaticMarkup(
    React.createElement(TooltipProvider, null, React.createElement(SidebarProjectsList, {
      viewMode,
      timelineBoundaries: getTimelineBoundaries(NOW, 1),
      // Mirrors SessionSidebar: workspace scopes to the selected folder (or the
      // mixed list when none is selected); the other views see every folder.
      sectionsForRender: workspace && selected ? [selected] : sections,
      allFoldersOnlySection: workspace && selected ? null : homeSection,
      isAllFoldersView: workspace ? selected === null : viewMode === 'timeline',
      projectSections: sections,
      activeProjectId: selected?.project.id ?? null,
      showOnlyMainWorkspace: false,
      hasSessionSearchQuery: searching,
      archivedShelfItems,
      emptyState: React.createElement('div', { 'data-testid': 'empty' }),
      searchEmptyState: React.createElement('div', { 'data-testid': 'search-empty' }),
      renderSessionNode: (node, _depth, _directory, projectId, _archived, secondaryMeta) =>
        React.createElement('span', {
          'data-session-id': node.session.id,
          'data-project-id': projectId ?? '',
          'data-folder-label': secondaryMeta?.showFolderLabel ? secondaryMeta.projectLabel ?? '' : '',
        }),
      renderGroupSessions: (group, groupKey, projectId) =>
        React.createElement('div', { 'data-group-key': groupKey },
          group.sessions.map((node) => React.createElement(FolderRow, {
            key: node.session.id,
            id: node.session.id,
            projectId: projectId ?? '',
          }))),
      getOrderedGroups: (_projectId, groups) => groups,
      setGroupOrderByProject: noop,
      homeDirectory: '/home/tester',
      collapsedProjects: new Set(collapsed),
      hideDirectoryControls,
      projectRepoStatus: new Map(),
      mobileVariant: false,
      alwaysShowActions,
      toggleProject: noop,
      setActiveProjectIdOnly: noop,
      setActiveMainTab: noop,
      setSessionSwitcherOpen: noop,
      openNewSessionDraft: noop,
      openProjectEditDialog: noop,
      removeProject: noop,
      reorderProjects: noop,
      openSidebarMenuKey: null,
      setOpenSidebarMenuKey: noop,
      isInlineEditing: false,
    })),
  );
};

const sessionIds = (markup: string): string[] =>
  [...markup.matchAll(/data-session-id="([^"]+)"/g)].map((match) => match[1]!);

const projectOf = (markup: string, sessionId: string): string | undefined =>
  new RegExp(`data-session-id="${sessionId}" data-project-id="([^"]*)"`).exec(markup)?.[1];

describe('sidebar view modes over one dataset', () => {
  test('every view shows the same sessions and switching back restores the first view', () => {
    const sections = [alpha, beta];
    const workspace = render({ viewMode: 'workspace', sections });
    const folder = render({ viewMode: 'folder', sections });
    const timeline = render({ viewMode: 'timeline', sections });
    const threads = render({ viewMode: 'threads', sections });

    const expected = ['alpha-old', 'alpha-today', 'beta-yesterday', 'home-today'];
    expect([...sessionIds(threads)].sort()).toEqual(expected);
    expect([...sessionIds(workspace)].sort()).toEqual(expected);
    expect([...sessionIds(folder)].sort()).toEqual(expected);
    expect([...sessionIds(timeline)].sort()).toEqual(expected);

    expect(render({ viewMode: 'workspace', sections })).toBe(workspace);
    expect(render({ sections })).toBe(workspace);
  });

  test('workspace keeps scoping to the selected folder while the other views show all folders', () => {
    const sections = [alpha, beta];
    expect(sessionIds(render({ viewMode: 'workspace', sections, selected: beta }))).toEqual(['beta-yesterday']);
    expect(sessionIds(render({ viewMode: 'folder', sections, selected: beta }))).toHaveLength(4);
    expect(sessionIds(render({ viewMode: 'timeline', sections, selected: beta }))).toHaveLength(4);
  });

  test('by folder gives the No folder header the New session action of a folder header', () => {
    const markup = render({ viewMode: 'folder', sections: [alpha] });
    const homeMarkup = markup.slice(markup.indexOf('No folder'), markup.indexOf('Add folder'));
    expect(homeMarkup).toContain('aria-label="New session"');

    // Touch layouts have no hover, so the header keeps only its name and chevron.
    const touch = render({ viewMode: 'folder', sections: [alpha], alwaysShowActions: true });
    const touchHomeMarkup = touch.slice(touch.indexOf('No folder'), touch.indexOf('Add folder'));
    expect(touchHomeMarkup).not.toContain('aria-label="New session"');
  });

  test('by folder nests each session under its own folder, in folder order', () => {
    const markup = render({ viewMode: 'folder', sections: [beta, alpha] });
    expect(markup.indexOf('Beta')).toBeLessThan(markup.indexOf('Alpha'));
    expect(markup.indexOf('Alpha')).toBeLessThan(markup.indexOf('No folder'));
    expect(markup).toContain('data-group-key="alpha:alpha-root"');
    expect(markup).toContain('data-group-key="beta:beta-root"');
    expect(projectOf(markup, 'alpha-today')).toBe('alpha');
    expect(projectOf(markup, 'alpha-old')).toBe('alpha');
    expect(projectOf(markup, 'beta-yesterday')).toBe('beta');
    expect(projectOf(markup, 'home-today')).toBe('__home__');
    // Sessions sit between their folder header and the next one.
    expect(markup.indexOf('data-session-id="beta-yesterday"')).toBeLessThan(markup.indexOf('Alpha'));
    expect(markup.indexOf('data-session-id="alpha-today"')).toBeGreaterThan(markup.indexOf('Alpha'));
  });

  test('timeline orders by recency across folders and keeps each folder label', () => {
    const markup = render({ viewMode: 'timeline', sections: [alpha, beta] });

    expect(sessionIds(markup)).toEqual(['alpha-today', 'home-today', 'beta-yesterday', 'alpha-old']);
    expect([...markup.matchAll(/data-timeline-bucket="([^"]+)"/g)].map((match) => match[1]))
      .toEqual(['today', 'yesterday', 'older']);
    expect(markup).toContain('data-session-id="alpha-today" data-project-id="alpha" data-folder-label="Alpha"');
    expect(markup).toContain('data-session-id="beta-yesterday" data-project-id="beta" data-folder-label="Beta"');
  });

  test('a closed folder leaves every view and takes only its own sessions', () => {
    for (const viewMode of ['workspace', 'folder', 'timeline'] as const) {
      const markup = render({ viewMode, sections: [alpha] });
      expect([...sessionIds(markup)].sort()).toEqual(['alpha-old', 'alpha-today', 'home-today']);
      expect(markup).not.toContain('Beta');
    }
  });

  test('a deleted session leaves every view and an emptied folder stays listed by folder', () => {
    const alphaAfterDelete = makeSection('alpha', 'Alpha', [alpha.groups[0]!.sessions[1]!]);
    const betaEmptied = makeSection('beta', 'Beta', []);
    const sections = [alphaAfterDelete, betaEmptied];

    for (const viewMode of ['workspace', 'folder', 'timeline'] as const) {
      expect([...sessionIds(render({ viewMode, sections }))].sort()).toEqual(['alpha-old', 'home-today']);
    }
    expect(render({ viewMode: 'folder', sections })).toContain('Beta');
    expect([...render({ viewMode: 'timeline', sections }).matchAll(/data-timeline-bucket="([^"]+)"/g)].map((match) => match[1]))
      .toEqual(['today', 'older']);
  });

  test('empty data renders the empty state in every view', () => {
    for (const viewMode of ['workspace', 'folder', 'timeline'] as const) {
      const markup = render({ viewMode, sections: [], homeSection: null });
      expect(markup).toContain('data-testid="empty"');
      expect(sessionIds(markup)).toEqual([]);
    }
  });

  test('folders without sessions still list in the by-folder view and timeline shows the empty state', () => {
    const sections = [makeSection('alpha', 'Alpha', []), makeSection('beta', 'Beta', [])];

    const folder = render({ viewMode: 'folder', sections, homeSection: null });
    expect(folder).toContain('Alpha');
    expect(folder).toContain('Beta');

    const timeline = render({ viewMode: 'timeline', sections, homeSection: null });
    expect(timeline).toContain('data-testid="empty"');
    expect(timeline).not.toContain('data-timeline-bucket');
  });

  test('collapsing a folder hides only that folder\'s sessions', () => {
    const markup = render({ viewMode: 'folder', sections: [alpha, beta], collapsed: ['alpha'] });

    expect(markup).toContain('Alpha');
    expect([...sessionIds(markup)].sort()).toEqual(['beta-yesterday', 'home-today']);
  });
});

describe('Threads and By folder shelves', () => {
  const realNow = Date.now;
  const setNow = (time: number) => {
    Date.now = () => time;
  };
  afterEach(() => {
    Date.now = realNow;
  });

  const shelfOf = (markup: string, sessionId: string): string | null => {
    const at = markup.indexOf(`data-session-id="${sessionId}"`);
    if (at < 0) return null;
    const before = markup.slice(0, at);
    const shelf = before.lastIndexOf('data-session-shelf="');
    return shelf < 0 ? null : /data-session-shelf="([^"]+)"/.exec(before.slice(shelf))![1]!;
  };

  test('Threads has no Settled shelf: a long-idle session stays under Recent', () => {
    setNow(NOW);
    const markup = render({ viewMode: 'threads', sections: [alpha, beta] });
    // alpha-old is 90 days idle and still listed, newest first.
    expect(sessionIds(markup)).toEqual(['alpha-today', 'home-today', 'beta-yesterday', 'alpha-old']);
    expect(markup).not.toContain('data-session-shelf="settled"');
    expect(markup).not.toContain('Settled');
    expect(markup).not.toContain('data-session-shelf="working"');
    // With no other section beside it, the list needs no name.
    expect(markup).not.toContain('>Recent</div>');
  });

  test('By folder keeps long-idle sessions in their folder and shows no Settled shelf', () => {
    setNow(NOW);
    const markup = render({ viewMode: 'folder', sections: [alpha, beta] });
    expect([...sessionIds(markup)].sort()).toEqual(['alpha-old', 'alpha-today', 'beta-yesterday', 'home-today']);
    expect(markup).toContain('data-group-key="alpha:alpha-root"');
    expect(markup).not.toContain('data-session-shelf="settled"');
    expect(shelfOf(markup, 'alpha-old')).toBeNull();
  });

  test('a By folder search keeps every match in its folder, and rows keep their shelf state for their menus', () => {
    setNow(NOW);
    const markup = render({ viewMode: 'folder', sections: [alpha, beta], searching: true });
    expect([...sessionIds(markup)].sort()).toEqual(['alpha-old', 'alpha-today', 'beta-yesterday', 'home-today']);
    expect(markup).not.toContain('data-session-shelf=');
    expect(projectOf(markup, 'alpha-old')).toBe('alpha');
    // The shelf layout steps aside, but rows still read their shelf section,
    // so a match's menu offers Snooze (or Wake) as it would outside a search.
    expect(markup).toContain('data-session-id="alpha-today" data-project-id="alpha" data-row-shelf="active"');
  });

  // Archived sessions only reach the sections during a search, or in Timeline
  // (useSessionSidebarSections.test.tsx); every view then lists them in place.
  const archived = { ...makeNode('alpha-archived', '/work/alpha', NOW - HOUR / 2) };
  archived.session = { ...archived.session, time: { ...archived.session.time, archived: NOW - HOUR / 4 } } as SessionNode['session'];
  const alphaWithArchived = makeSection('alpha', 'Alpha', [archived, ...alpha.groups[0]!.sessions]);

  test('Threads lists an archived match in place, newest first', () => {
    setNow(NOW);
    const markup = render({ viewMode: 'threads', sections: [alphaWithArchived, beta] });
    expect(sessionIds(markup)).toEqual(['alpha-archived', 'alpha-today', 'home-today', 'beta-yesterday', 'alpha-old']);
  });

  test('By folder lists an archived match in its folder', () => {
    setNow(NOW);
    const markup = render({ viewMode: 'folder', sections: [alphaWithArchived, beta] });
    expect(projectOf(markup, 'alpha-archived')).toBe('alpha');
  });

  test('a Threads search that matches only No folder sessions lists them', () => {
    setNow(NOW);
    const markup = render({ viewMode: 'threads', sections: [], searching: true });
    expect(sessionIds(markup)).toEqual(['home-today']);
    expect(markup).not.toContain('data-testid="search-empty"');
  });

  test('Timeline lists archived sessions by recency', () => {
    setNow(NOW);
    const markup = render({ viewMode: 'timeline', sections: [alphaWithArchived, beta] });
    expect(sessionIds(markup).slice(0, 2)).toEqual(['alpha-archived', 'alpha-today']);
  });
});

describe('Archived shelf', () => {
  const EXPANDED_KEY = 'oc.sidebar.shelves.expanded';
  afterEach(() => {
    getDeferredSafeStorage().removeItem(EXPANDED_KEY);
  });

  const archivedItem = (id: string, archivedAt: number): ThreadsListItem => {
    const node = makeNode(id, '/work/alpha', archivedAt - HOUR);
    node.session = { ...node.session, time: { ...node.session.time, archived: archivedAt } } as SessionNode['session'];
    return { node, project: alpha.project, projectLabel: 'Alpha', isPinned: false, timestamp: archivedAt, globalSession: false };
  };
  const archivedItems = Array.from({ length: 12 }, (_, index) => archivedItem(`archived-${index}`, NOW - index * HOUR));

  for (const viewMode of ['threads', 'folder', 'workspace'] as const) {
    test(`${viewMode} ends with a collapsed Archived shelf that counts its sessions`, () => {
      const markup = render({ viewMode, sections: [alpha, beta], archivedShelfItems: archivedItems });
      expect(markup).toContain('data-session-shelf="archived"');
      expect(markup).toContain('Archived');
      expect(markup).toContain('>12<');
      expect(sessionIds(markup).some((id) => id.startsWith('archived-'))).toBe(false);
      // Nothing follows the shelf: it is the last section of the list.
      expect(markup.indexOf('data-session-shelf="archived"')).toBeGreaterThan(markup.lastIndexOf('data-session-id="'));
    });
  }

  test('an open Archived shelf shows its first page, newest first, then offers the rest', () => {
    getDeferredSafeStorage().setItem(EXPANDED_KEY, JSON.stringify(['archived']));
    const markup = render({ viewMode: 'threads', sections: [alpha, beta], archivedShelfItems: archivedItems });
    const shown = sessionIds(markup).filter((id) => id.startsWith('archived-'));
    expect(shown).toEqual(archivedItems.slice(0, 10).map((item) => item.node.session.id));
    expect(markup).toContain('Show 2 more');
  });

  test('Timeline and a search have no Archived shelf', () => {
    expect(render({ viewMode: 'timeline', sections: [alpha, beta], archivedShelfItems: archivedItems }))
      .not.toContain('data-session-shelf="archived"');
    expect(render({ viewMode: 'workspace', sections: [alpha, beta], archivedShelfItems: archivedItems, searching: true }))
      .not.toContain('data-session-shelf="archived"');
  });

  for (const viewMode of ['threads', 'folder', 'workspace'] as const) {
    test(`${viewMode} with no folders and only archived sessions still offers the shelf`, () => {
      const markup = render({ viewMode, sections: [], homeSection: null, archivedShelfItems: archivedItems });
      expect(markup).toContain('data-session-shelf="archived"');
    });
  }

  test('Threads whose every session is archived shows the shelf instead of the empty state', () => {
    const emptied = makeSection('alpha', 'Alpha', []);
    const markup = render({ viewMode: 'threads', sections: [emptied], homeSection: null, archivedShelfItems: archivedItems });
    expect(markup).toContain('data-session-shelf="archived"');
    expect(markup).not.toContain('data-testid="empty"');
  });
});

describe('archived shelf folder filter', () => {
  const archivedAt = NOW - 24 * HOUR;
  const archivedItemFor = (
    id: string,
    project: ProjectSection['project'],
    projectLabel: string,
    globalSession: boolean,
  ): ThreadsListItem => {
    const node = makeNode(id, project.normalizedPath, archivedAt);
    node.session = { ...node.session, time: { ...node.session.time, archived: archivedAt } } as SessionNode['session'];
    return { node, project, projectLabel, isPinned: false, timestamp: archivedAt, globalSession };
  };
  const mixedArchivedItems = [
    archivedItemFor('arch-alpha', alpha.project, 'Alpha', false),
    archivedItemFor('arch-home', home.project, 'No folder', true),
    archivedItemFor('arch-beta', beta.project, 'Beta', false),
    archivedItemFor('arch-beta-2', beta.project, 'Beta', false),
  ];
  const storage = getDeferredSafeStorage();
  const FILTER_KEY = 'oc.sidebar.archivedFolderFilter';
  const EXPANDED_KEY = 'oc.sidebar.shelves.expanded';

  const archivedSection = (markup: string): string => (
    markup.slice(markup.indexOf('data-session-shelf="archived"'))
  );

  const withStorage = (entries: Record<string, string>, run: () => void) => {
    Object.entries(entries).forEach(([key, value]) => storage.setItem(key, value));
    try {
      run();
    } finally {
      storage.setItem(FILTER_KEY, 'all');
      storage.setItem(EXPANDED_KEY, JSON.stringify([]));
    }
  };
  const OPEN = JSON.stringify(['archived']);

  test('a closed, unfiltered Archived heading shows only its label and full count', () => {
    const section = archivedSection(render({ viewMode: 'folder', sections: [alpha, beta], archivedShelfItems: mixedArchivedItems }));
    expect(section).toContain('>4<');
    expect(section).not.toContain('Filter by folder');
    expect(section).not.toContain('Clear folder filter');
    // The heading grows to the mobile touch-target height instead of a fixed row.
    expect(section).toContain('min-h-7');
  });

  test('an open Archived shelf offers the filter menu, hidden until hover', () => {
    withStorage({ [EXPANDED_KEY]: OPEN }, () => {
      const section = archivedSection(render({ viewMode: 'folder', sections: [alpha, beta], archivedShelfItems: mixedArchivedItems }));
      expect(section).toContain('aria-label="Filter by folder"');
      expect(section).toContain('group-hover/heading:opacity-100');
      expect(section).not.toContain('Clear folder filter');
    });
  });

  test('a stored filter limits the rows and the count and names the folder in a pill that clears it', () => {
    withStorage({ [FILTER_KEY]: 'beta', [EXPANDED_KEY]: OPEN }, () => {
      const section = archivedSection(render({ viewMode: 'folder', sections: [alpha, beta], archivedShelfItems: mixedArchivedItems }));
      expect(section).toContain('aria-label="Clear folder filter: Beta"');
      expect(section).toContain('>2<');
      const ids = sessionIds(section);
      expect(ids).toContain('arch-beta');
      expect(ids).toContain('arch-beta-2');
      expect(ids).not.toContain('arch-alpha');
      expect(ids).not.toContain('arch-home');
    });
  });

  test('a closed shelf keeps the active filter visible in its heading', () => {
    withStorage({ [FILTER_KEY]: 'beta' }, () => {
      const section = archivedSection(render({ viewMode: 'threads', sections: [alpha, beta], archivedShelfItems: mixedArchivedItems }));
      expect(section).toContain('Clear folder filter: Beta');
      expect(section).toContain('>2<');
      expect(section).not.toContain('Filter by folder');
    });
  });

  test('a stored selection whose folder holds no archived session falls back to All', () => {
    withStorage({ [FILTER_KEY]: 'gamma', [EXPANDED_KEY]: OPEN }, () => {
      const section = archivedSection(render({ viewMode: 'folder', sections: [alpha, beta], archivedShelfItems: mixedArchivedItems }));
      expect(section).toContain('>4<');
      expect(section).not.toContain('Clear folder filter');
    });
  });

  test('Threads offers the same filter on its open Archived heading', () => {
    withStorage({ [EXPANDED_KEY]: OPEN }, () => {
      const section = archivedSection(render({ viewMode: 'threads', sections: [alpha, beta], archivedShelfItems: mixedArchivedItems }));
      expect(section).toContain('aria-label="Filter by folder"');
    });
  });

  test('no filter when every archived session is in one folder', () => {
    withStorage({ [EXPANDED_KEY]: OPEN }, () => {
      const oneFolder = mixedArchivedItems.filter((item) => item.project.id === 'beta');
      const section = archivedSection(render({ viewMode: 'threads', sections: [alpha, beta], archivedShelfItems: oneFolder }));
      expect(section).not.toContain('Filter by folder');
    });
  });

  test('Workspace scoped to one folder ignores the stored filter and offers none', () => {
    withStorage({ [FILTER_KEY]: 'beta', [EXPANDED_KEY]: OPEN }, () => {
      const section = archivedSection(render({ viewMode: 'workspace', sections: [alpha, beta], selected: alpha, archivedShelfItems: mixedArchivedItems }));
      expect(section).toContain('>4<');
      expect(section).not.toContain('Filter by folder');
      expect(section).not.toContain('Clear folder filter');
    });
  });

  test('Workspace on All sessions offers the filter', () => {
    withStorage({ [EXPANDED_KEY]: OPEN }, () => {
      const section = archivedSection(render({ viewMode: 'workspace', sections: [alpha, beta], archivedShelfItems: mixedArchivedItems }));
      expect(section).toContain('aria-label="Filter by folder"');
    });
  });
});
