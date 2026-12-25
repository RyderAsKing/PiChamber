import React from 'react';

import { MobileSurfaceHeader } from '@/apps/MobileSurfaceHeader';
import { Icon } from '@/components/icon/Icon';
import { FileTypeIcon } from '@/components/icons/FileTypeIcon';
import { sidebarRowIconClassName, sidebarRowLabelClassName, sidebarSessionRowClassName } from '@/components/session/sidebar/utils';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { ScrollShadow } from '@/components/ui/ScrollShadow';
import { WorkingMark } from '@/components/ui/WorkingMark';
import { formatFileSize } from '@/lib/formatFileSize';
import { cn } from '@/lib/utils';
import { getDisplayPath, getFileName, getParentWithin, type FileNode } from './filesViewModel';
import { useFilesViewSearch } from './useFilesViewSearch';
import { useFolders } from './useFolders';

const Row: React.FC<{ icon: React.ReactNode; onClick: () => void; children: React.ReactNode; 'aria-label'?: string }> = ({ icon, children, ...button }) => (
  <button type="button" className={cn(sidebarSessionRowClassName, 'px-2')} style={{ touchAction: 'manipulation' }} {...button}>
    {icon}
    {children}
  </button>
);

const FileRow: React.FC<{ node: FileNode; detail?: string; onOpen: (node: FileNode) => void }> = ({ node, detail, onOpen }) => {
  const isFolder = node.type === 'directory';
  return (
    <Row
      onClick={() => onOpen(node)}
      icon={isFolder
        ? <Icon name="folder-3-fill" className={cn(sidebarRowIconClassName, 'text-primary/80')} />
        : <FileTypeIcon filePath={node.path} className={sidebarRowIconClassName} />}
    >
      <span className={cn(sidebarRowLabelClassName, 'flex-1 text-foreground')}>{node.name}</span>
      {detail ? <span className="shrink-0 typography-micro text-muted-foreground">{detail}</span> : null}
      {isFolder ? <Icon name="arrow-right-s" className="size-4 shrink-0 text-subtle-foreground" /> : null}
    </Row>
  );
};

export const PhoneMessage: React.FC<{ children: string; loading?: boolean }> = ({ children, loading = false }) => (
  <div className="flex h-full items-center justify-center px-6 text-center">
    <div className="flex max-w-sm flex-col items-center gap-2">
      {loading ? <WorkingMark className="size-5 text-muted-foreground" /> : <Icon name="folder-open-fill" className="size-6 text-muted-foreground" />}
      <p className="typography-ui-label font-semibold text-foreground">{children}</p>
    </div>
  </div>
);

/** A phone's way to a file: one folder at a time, or by name. */
export const PhoneFolder: React.FC<{ root: string; isVisible: boolean; onOpenFile: (path: string) => void }> = ({ root, isVisible, onOpenFile }) => {
  const [folder, setFolder] = React.useState(root);
  const [query, setQuery] = React.useState('');
  const [refreshing, setRefreshing] = React.useState(false);
  const { folders, load } = useFolders(root, true);
  const search = useFilesViewSearch({ directory: root, query, phone: true });
  const { nodes, error } = folders[folder] ?? {};
  const isSearch = query.trim() !== '';
  const parent = isSearch ? null : getParentWithin(folder, root);
  const nameOf = (path: string) => (path === root ? 'Project files' : getFileName(path));

  React.useEffect(() => { if (isVisible) void load([folder]); }, [folder, isVisible, load]);

  const refresh = () => {
    setRefreshing(true);
    void load([folder]).finally(() => setRefreshing(false));
  };
  const open = (node: FileNode) => (node.type === 'directory' ? setFolder(node.path) : onOpenFile(node.path));

  const renderList = () => {
    if (isSearch) {
      if (search.searching) return <PhoneMessage loading>Loading...</PhoneMessage>;
      if (search.failed) return <PhoneMessage>Search failed. Edit the search to try again.</PhoneMessage>;
      if (search.results.length === 0) return <PhoneMessage>No files found.</PhoneMessage>;
      return search.results.map((node) => (
        <FileRow key={node.path} node={node} detail={node.relativePath ?? getDisplayPath(root, node.path)} onOpen={open} />
      ));
    }
    if (error) return <PhoneMessage>{error}</PhoneMessage>;
    if (!nodes) return <PhoneMessage loading>Loading...</PhoneMessage>;
    return (
      <>
        {parent ? (
          <Row
            aria-label={`Up one level to ${nameOf(parent)}`}
            onClick={() => setFolder(parent)}
            icon={<Icon name="arrow-left" className={cn(sidebarRowIconClassName, 'text-muted-foreground')} />}
          >
            <span className={cn(sidebarRowLabelClassName, 'flex-1 text-muted-foreground')}>Up one level</span>
          </Row>
        ) : null}
        {nodes.length === 0 ? (
          <div className="px-3 py-8 text-center typography-ui-label text-muted-foreground">This directory is empty.</div>
        ) : null}
        {nodes.map((node) => <FileRow key={node.path} node={node} detail={formatFileSize(node.size)} onOpen={open} />)}
      </>
    );
  };

  return (
    <div className="flex h-full flex-col overflow-hidden bg-background text-foreground">
      <MobileSurfaceHeader
        leading={parent ? (
          <Button type="button" variant="ghost" size="icon" aria-label={`Back to ${nameOf(parent)}`} onClick={() => setFolder(parent)} style={{ touchAction: 'manipulation' }}>
            <Icon name="arrow-left" className="size-4" />
          </Button>
        ) : undefined}
        icon={folder === root ? 'file-text' : 'folder'}
        title={nameOf(folder)}
        actions={(
          <Button type="button" variant="ghost" size="icon" aria-label="Refresh files" onClick={refresh} disabled={refreshing} style={{ touchAction: 'manipulation' }}>
            {refreshing ? <WorkingMark className="size-4" /> : <Icon name="refresh" className="size-4" />}
          </Button>
        )}
      />
      <div className="relative shrink-0 px-3 py-2">
        <Icon name="search" className="pointer-events-none absolute left-5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
        <Input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Search files" className="h-8 pl-7" />
      </div>
      <ScrollShadow className="flex min-h-0 w-full flex-1 flex-col overflow-y-auto px-1 pb-3">{renderList()}</ScrollShadow>
    </div>
  );
};
