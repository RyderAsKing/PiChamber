import React from 'react';

import { MobileSurfaceHeader } from '@/apps/MobileSurfaceHeader';
import { Icon } from '@/components/icon/Icon';
import { FileTypeIcon } from '@/components/icons/FileTypeIcon';
import { toast } from '@/components/ui';
import { Button } from '@/components/ui/button';
import { ScrollShadow } from '@/components/ui/ScrollShadow';
import { WorkingMark } from '@/components/ui/WorkingMark';
import { useLoaded } from '@/hooks/useLoaded';
import { errorMessage } from '@/lib/errorMessage';
import { getLanguageFromExtension, isImageFile } from '@/lib/fileTypes';
import { DiffView } from '@/lib/lazyViews';
import { getGitRailPresentation } from '@/lib/surfaces/registry';
import { PierreDiffViewer } from '../PierreDiffViewer';
import { BranchSelector } from './BranchSelector';
import { ChangesPanel } from './ChangesPanel';
import { CommitSection } from './CommitSection';
import { SyncActions } from './SyncActions';
import type { GitActions } from './useGitActions';
import { useGitIndexMoves } from './useGitIndexMoves';
import type { GitRepository } from './useGitRepository';

const PAGE = 'flex h-full flex-col overflow-hidden bg-background text-foreground';

const Message: React.FC<{ title: string; children?: React.ReactNode; icon?: 'git-branch' | 'working' }> = ({ title, children, icon }) => (
  <div className="flex h-full items-center justify-center px-6 text-center">
    <div className="flex max-w-sm flex-col items-center gap-2">
      {icon === 'working' ? <WorkingMark className="size-5 text-muted-foreground" /> : null}
      {icon === 'git-branch' ? <Icon name="git-branch" className="size-6 text-muted-foreground" /> : null}
      <p className="typography-ui-label font-semibold text-foreground">{title}</p>
      {children}
    </div>
  </div>
);

const Detail: React.FC<{ children: React.ReactNode }> = ({ children }) => <p className="typography-meta text-muted-foreground">{children}</p>;

/** The page while there is no repository to show. */
const PlainPage: React.FC<{ isGitRepo: boolean | null; place?: string; children: React.ReactNode }> = ({ isGitRepo, place, children }) => {
  const { label, icon } = getGitRailPresentation(isGitRepo);
  return (
    <div className={PAGE}>
      <MobileSurfaceHeader icon={icon} title={label} />
      {place ? <p className="shrink-0 truncate px-3 py-2 typography-ui-label text-muted-foreground">{place}</p> : null}
      <div className="min-h-0 flex-1">{children}</div>
    </div>
  );
};

export const MobileGitWithoutFolder = () => (
  <PlainPage isGitRepo={null}><Message title="Select a session or directory to view Git status" /></PlainPage>
);

interface SelectedFile {
  path: string;
  staged: boolean;
}

const FileDiffPage: React.FC<SelectedFile & { repository: GitRepository; onBack: () => void }> = ({ path, staged, repository, onBack }) => {
  const { git, directory, files } = repository;
  const isChanged = files.some((file) => file.path === path);
  const { data: diff, error, reload } = useLoaded(React.useMemo(() => (
    isChanged ? () => git.getGitFileDiff(directory, { path, staged: staged || undefined }) : null
  ), [directory, git, isChanged, path, staged]));

  const content = () => {
    if (!isChanged) {
      return <Message icon="git-branch" title="File is no longer changed"><Detail>Go back to Changes and refresh the list.</Detail></Message>;
    }
    if (error) {
      return (
        <Message title="Failed to load diff">
          <Detail>{error}</Detail>
          <Button type="button" size="sm" variant="outline" onClick={reload}>Retry</Button>
        </Message>
      );
    }
    if (!diff) return <Message icon="working" title="Loading diff..." />;
    if (diff.isBinary) return <Message icon="git-branch" title="Content of this file cannot be viewed." />;
    if (isImageFile(path)) return <Message icon="git-branch" title="Image diffs are not available in mobile Changes yet." />;
    return (
      <ScrollShadow className="h-full overflow-y-auto overflow-x-hidden p-3" data-diff-virtual-root data-diff-virtual-content>
        <PierreDiffViewer
          original={diff.original ?? ''}
          modified={diff.modified ?? ''}
          language={getLanguageFromExtension(path) || 'text'}
          fileName={path}
          renderSideBySide={false}
          wrapLines
        />
      </ScrollShadow>
    );
  };

  return (
    <div className={PAGE}>
      <MobileSurfaceHeader
        leading={<Button type="button" variant="ghost" size="icon" aria-label="Back" onClick={onBack}><Icon name="arrow-left" className="size-4" /></Button>}
        icon={<FileTypeIcon filePath={path} className="size-4 shrink-0" />}
        title={path}
      />
      <div className="min-h-0 flex-1 overflow-hidden">{content()}</div>
    </div>
  );
};

interface MobileGitChromeProps {
  repository: GitRepository;
  actions: GitActions;
  initialFile: SelectedFile | null;
}

/** The Git panel on a phone: the changed files with a commit box, or one file's diff. */
export const MobileGitChrome: React.FC<MobileGitChromeProps> = ({ repository, actions, initialFile }) => {
  const { git, directory, isGitRepo, status, files, staged, working, refresh } = repository;
  const { move, isMoving } = useGitIndexMoves(repository);
  const [selected, setSelected] = React.useState(initialFile);
  const [reverting, setReverting] = React.useState<ReadonlySet<string>>(new Set());

  const revert = async (paths: string[], scope: 'working' | 'all') => {
    setReverting((last) => new Set([...last, ...paths]));
    const failures: string[] = [];
    await Promise.all(paths.map((path) => git.revertGitFile(directory, path, { scope }).catch((error) => { failures.push(errorMessage(error)); })));
    await refresh();
    const count = paths.length - failures.length;
    const reverted = `Reverted ${scope === 'working' ? paths[0] : `${count} ${count === 1 ? 'file' : 'files'}`}`;
    if (failures.length === 0) toast.success(reverted);
    else if (count === 0) toast.error(failures[0]);
    else toast.warning(`${reverted}, ${failures.length} failed`);
    setReverting((last) => new Set([...last].filter((path) => !paths.includes(path))));
  };

  if (isGitRepo === false) {
    return (
      <PlainPage isGitRepo={false} place={directory}>
        <React.Suspense fallback={<Message icon="working" title="Loading last turn changes..." />}>
          <DiffView diffScope="turn" />
        </React.Suspense>
      </PlainPage>
    );
  }
  if (!isGitRepo || !status) {
    return <PlainPage isGitRepo={isGitRepo} place={directory}><Message icon="working" title="Checking repository..." /></PlainPage>;
  }
  if (selected) return <FileDiffPage {...selected} repository={repository} onBack={() => setSelected(null)} />;

  return (
    <div className={PAGE}>
      <MobileSurfaceHeader
        leading={<div className="-ml-2 min-w-0 flex-1"><BranchSelector repository={repository} actions={actions} /></div>}
        actions={<SyncActions repository={repository} actions={actions} />}
      />
      {files.length > 0 ? (
        <>
          <div className="min-h-0 flex-1 overflow-hidden px-3 pt-2">
            <ChangesPanel
              staged={staged}
              working={working}
              diffStats={status.diffStats}
              reverting={reverting}
              onMove={move}
              onViewDiff={(path, isStaged) => setSelected({ path, staged: isStaged })}
              onRevert={(path) => void revert([path], 'working')}
              onRevertAll={(paths) => revert(paths, 'all')}
            />
          </div>
          <div className="shrink-0 border-t border-border/40 px-3 pb-3 pt-3">
            <CommitSection stagedCount={staged.length} actions={actions} isMoving={isMoving} />
          </div>
        </>
      ) : (
        <div className="min-h-0 flex-1">
          <Message icon="git-branch" title="Working tree clean"><Detail>There are no changed files in this workspace.</Detail></Message>
        </div>
      )}
    </div>
  );
};
