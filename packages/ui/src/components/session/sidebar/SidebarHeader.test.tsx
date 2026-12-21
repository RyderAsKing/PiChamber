import { describe, expect, test } from 'bun:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { TooltipProvider } from '@/components/ui/tooltip';
import { SidebarHeader, type SidebarHeaderFolderFilter } from './SidebarHeader';
import { FOLDER_FILTER_ALL, buildFolderFilterOptions } from './sidebarFolderFilter';

const noop = () => {};
const options = buildFolderFilterOptions([
  { id: 'alpha', label: 'Alpha' },
  { id: 'beta', label: 'Beta', directory: '/work/beta' },
], true);

const render = (folderFilter: SidebarHeaderFolderFilter | null, mobileVariant = false): string => renderToStaticMarkup(
  React.createElement(TooltipProvider, null, React.createElement(SidebarHeader, {
    hideDirectoryControls: false,
    handleOpenDirectoryDialog: noop,
    onOpenArchive: noop,
    headerActionIconClass: 'size-4',
    headerActionButtonClass: '',
    isSessionSearchOpen: false,
    setIsSessionSearchOpen: noop,
    sessionSearchInputRef: React.createRef<HTMLInputElement>(),
    sessionSearchQuery: '',
    setSessionSearchQuery: noop,
    hasSessionSearchQuery: false,
    searchMatchCount: 0,
    selectionModeEnabled: false,
    onToggleSelectionMode: noop,
    folderFilter,
    mobileVariant,
    onOpenInstances: noop,
    instanceLabel: 'Studio LAN',
  })),
);

describe('sidebar header folder filter', () => {
  test('offers the filter beside search, with no pill while every folder shows', () => {
    const markup = render({ options, selected: FOLDER_FILTER_ALL, onSelect: noop });
    expect(markup).toContain('aria-label="Filter by folder"');
    expect(markup.indexOf('Filter by folder')).toBeLessThan(markup.indexOf('Search sessions'));
    expect(markup).not.toContain('Clear folder filter');
  });

  test('names an active filter in the button and a pill that clears it', () => {
    const markup = render({ options, selected: 'beta', onSelect: noop });
    expect(markup).toContain('aria-label="Filter by folder: Beta"');
    expect(markup).toContain('aria-label="Clear folder filter: Beta"');
    expect(markup).toContain('data-project-icon');
    expect(markup).toContain('aria-label="Servers: Studio LAN"');
  });

  test('has no filter where the view does not mix folders', () => {
    const markup = render(null);
    expect(markup).not.toContain('Filter by folder');
  });

  test('has no filter button when only one folder holds sessions', () => {
    const one = buildFolderFilterOptions([{ id: 'alpha', label: 'Alpha' }], false);
    const markup = render({ options: one, selected: FOLDER_FILTER_ALL, onSelect: noop });
    expect(markup).not.toContain('Filter by folder');
  });

  test('puts the filter in the phone header too, with the same clearing pill', () => {
    const markup = render({ options, selected: 'beta', onSelect: noop }, true);
    expect(markup).toContain('>Sessions<');
    expect(markup.indexOf('Filter by folder: Beta')).toBeLessThan(markup.indexOf('Search sessions'));
    expect(markup).toContain('aria-label="Clear folder filter: Beta"');
    expect(markup).not.toContain('Close sessions');
  });
});
