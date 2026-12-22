import React from 'react';
import { Icon } from '@/components/icon/Icon';
import type { IconName } from '@/components/icon/icons';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';
import { Kbd, KeyHints, type KeyHint } from '@/components/ui/KeyHints';
import { MiddleTruncate } from '@/components/ui/MiddleTruncate';
import { useDeviceInfo } from '@/lib/device';
import { errorMessage } from '@/lib/errorMessage';
import { cn } from '@/lib/utils';
import { useProjectsStore } from '@/stores/useProjectsStore';
import { asFolder, folderKey, nameProblem, repositoryName, withoutEnd, withSlashes } from './addFolderPaths';
import { addFolder, cloneRepository, createProject } from './addFolderRequests';
import { useDirectoryBrowser } from './useDirectoryBrowser';

/**
 * The dialog keeps one frame, a field over a list over key hints, and each
 * step only changes what the field holds and what the list shows. Clone and
 * New project ask their question first, then pick the location.
 */
type Step = 'source' | 'folder' | 'clone-url' | 'clone-location' | 'new-name' | 'new-location';

const STEPS: Record<Step, {
  back?: Step;
  /** Kept in the header, so each step says what it is for. */
  task?: string;
  picksFolder?: boolean;
  description: string;
  label: string;
  placeholder: string;
}> = {
  source: {
    description: 'Choose where the project comes from, type a folder path, or paste a Git URL.',
    label: 'Filter sources, type a folder path, or paste a Git URL',
    placeholder: 'Choose a source, type a path, or paste a Git URL',
  },
  folder: {
    back: 'source', task: 'Open folder', picksFolder: true, label: 'Folder path', placeholder: '~/',
    description: 'Pick a folder on this server or type its path.',
  },
  'clone-url': {
    back: 'source', task: 'Clone', label: 'Repository URL', placeholder: 'https://github.com/owner/repo.git',
    description: 'Paste the URL of the repository to clone.',
  },
  'clone-location': {
    back: 'clone-url', task: 'Clone', picksFolder: true, label: 'Location', placeholder: '~/',
    description: 'Pick the folder the repository is cloned into.',
  },
  'new-name': {
    back: 'source', task: 'New project', label: 'Project name', placeholder: 'Project name',
    description: 'Name the new project.',
  },
  'new-location': {
    back: 'new-name', task: 'New project', picksFolder: true, label: 'Location', placeholder: '~/',
    description: 'Pick the folder the new project goes in.',
  },
};

const SOURCES: ReadonlyArray<{ step: Step; icon: IconName; title: string; description: string }> = [
  { step: 'folder', icon: 'folder-6', title: 'Folder on this server', description: 'Pick a folder that’s already here.' },
  { step: 'clone-url', icon: 'download-cloud', title: 'Clone a repository', description: 'Copy a Git repository from a URL.' },
  { step: 'new-name', icon: 'folder-add', title: 'New project', description: 'Start an empty folder, with Git if you want it.' },
];

/** Typing one of these into the first step skips straight to that source. */
const PATH = /^(~|\/|[a-zA-Z]:[\\/])/;
const GIT_URL = /^((https?|ssh|git):\/\/|[\w.-]+@[\w.-]+:|git@)/i;

/** The key that, with Enter, finishes the dialog. */
const isApple = /Mac|iPhone|iPad/.test(navigator.platform);
const FINISH_KEYS = [isApple ? '⌘' : 'Ctrl', '↵'];
const isFinishKey = (event: React.KeyboardEvent) =>
  (isApple ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey);

/** A tap on these leaves focus, and a phone's keyboard, where it is. */
const keepFocus = (event: React.MouseEvent) => event.preventDefault();

type Item = {
  key: string;
  kind: 'source' | 'toggle' | 'parent' | 'folder';
  select: () => void;
  content: React.ReactNode;
  label?: string;
  checked?: boolean;
};
type Message = { text: React.ReactNode; isProblem?: boolean; path?: string; actions?: React.ReactNode };

const mono = (text: string) => <span className="font-mono text-foreground">{text}</span>;

const AddFolder: React.FC<{ inputRef: React.RefObject<HTMLInputElement | null>; onClose: () => void }> = ({ inputRef, onClose }) => {
  const projects = useProjectsStore((state) => state.projects);
  const { isMobile, isTablet } = useDeviceInfo();
  const browser = useDirectoryBrowser(new Set(projects.map((project) => folderKey(project.path))));

  const [step, setStep] = React.useState<Step>('source');
  const [filter, setFilter] = React.useState('');
  const [url, setUrl] = React.useState('');
  const [name, setName] = React.useState('');
  const [withGit, setWithGit] = React.useState(true);
  const [highlighted, highlight] = React.useState<string | null>(null);
  const [isPending, setPending] = React.useState(false);
  const [failure, setFailure] = React.useState<string | null>(null);
  const activeRow = React.useRef<HTMLDivElement>(null);
  const listId = React.useId();

  const { back, task, picksFolder = false, description, label, placeholder } = STEPS[step];
  const repository = repositoryName(url);
  const newName = name.trim();
  const newNameProblem = nameProblem(newName);

  // An error answers the input that caused it; editing anything retires it.
  React.useEffect(() => setFailure(null), [browser.query, name, step, url]);

  // Each step hands the field focus again. On a touch screen only the steps
  // that need typing raise the keyboard.
  const opensKeyboard = !(isMobile || isTablet) || step === 'clone-url' || step === 'new-name';
  React.useLayoutEffect(() => {
    const input = inputRef.current;
    if (!input || !opensKeyboard) return;
    input.focus({ preventScroll: true });
    input.setSelectionRange(input.value.length, input.value.length);
    input.scrollLeft = input.scrollWidth;
  }, [inputRef, opensKeyboard, step]);

  const goTo = (next: Step) => {
    setStep(next);
    highlight(null);
  };
  const goBack = () => { if (back && !isPending) goTo(back); };

  const finish = async (work: () => Promise<void>) => {
    setPending(true);
    setFailure(null);
    try {
      await work();
      onClose();
    } catch (error) {
      setFailure(errorMessage(error, 'Something went wrong. Try again.'));
    } finally {
      setPending(false);
    }
  };

  // What the step's button does, whether it can, and what that comes to.
  let action: { verb: string; pendingVerb?: string; can: boolean; run: () => void } | undefined;
  let outcome: Message | undefined;
  const isReady = browser.isSettled && !browser.isPicking;
  const isUnreadable = browser.error !== null && browser.error !== 'not-found';

  /** For the two steps that put a new folder in the one being looked at. */
  const putHere = (folderName: string, says: string): Message => {
    const path = `${asFolder(browser.folder)}${folderName}`;
    if (browser.error === 'not-found') return { isProblem: true, text: 'This folder doesn’t exist. Pick a location that does.' };
    if (browser.error) return { isProblem: true, text: 'PiChamber can’t read this location.' };
    if (step === 'new-location' && newNameProblem) return { isProblem: true, text: newNameProblem, path };
    return browser.names.includes(folderName) ? { isProblem: true, text: 'Already exists:', path } : { text: says, path };
  };

  if (step === 'folder') {
    // Named like the other location steps, so the highlighted folder in the
    // list never reads as the one being added.
    const path = withoutEnd(browser.query.trim());
    const says = browser.isAdded ? 'Already added:' : browser.isNew ? 'Creates and adds' : 'Adds';
    if (path && (browser.isAdded || !isUnreadable)) outcome = { text: says, path };
    action = {
      verb: browser.isAdded ? 'Added' : browser.isNew ? 'Create and add' : 'Add',
      pendingVerb: 'Adding…',
      can: Boolean(browser.target) && !browser.isAdded && !isUnreadable && isReady,
      run: () => void finish(() => addFolder(browser.target, browser.isNew ? browser.createIn : undefined)),
    };
  } else if (step === 'clone-location') {
    outcome = putHere(repository, 'Clones into');
    action = {
      verb: 'Clone', pendingVerb: 'Cloning…', can: !outcome.isProblem && isReady,
      run: () => void finish(() => cloneRepository(url, browser.location)),
    };
  } else if (step === 'new-location') {
    outcome = putHere(newName, 'Creates');
    action = {
      verb: 'Create', pendingVerb: 'Creating…', can: !outcome.isProblem && isReady,
      run: () => void finish(() => createProject(browser.location, newName, withGit)),
    };
  } else if (step === 'clone-url') {
    action = { verb: 'Continue', can: Boolean(repository), run: () => goTo('clone-location') };
  } else if (step === 'new-name') {
    action = { verb: 'Continue', can: !newNameProblem, run: () => goTo('new-location') };
  }
  const canAct = Boolean(action?.can) && !isPending;
  const act = () => { if (canAct) action?.run(); };

  const items: Item[] = [];
  if (step === 'source') {
    for (const source of SOURCES) {
      if (!`${source.title} ${source.description}`.toLowerCase().includes(filter.trim().toLowerCase())) continue;
      items.push({
        key: source.step,
        kind: 'source',
        select: () => goTo(source.step),
        content: (
          <>
            <Icon name={source.icon} className="size-4 shrink-0 text-muted-foreground" />
            <span className="flex min-w-0 flex-1 flex-col py-0.5">
              <span className="truncate">{source.title}</span>
              <span className="truncate typography-meta text-muted-foreground">{source.description}</span>
            </span>
          </>
        ),
      });
    }
  }
  if (step === 'new-location') {
    items.push({
      key: 'git',
      kind: 'toggle',
      select: () => setWithGit(!withGit),
      checked: withGit,
      label: 'Initialize a Git repository',
      content: (
        <>
          <span className="pointer-events-none flex size-4 shrink-0 items-center justify-center">
            <Checkbox checked={withGit} onChange={setWithGit} />
          </span>
          <span className="flex-1 truncate">{'Initialize a Git repository'}</span>
        </>
      ),
    });
  }
  for (const row of picksFolder ? browser.rows : []) {
    items.push({
      key: row.isParent ? 'up' : `folder:${row.name}`,
      kind: row.isParent ? 'parent' : 'folder',
      // Going up lands on the folder just left, so Enter goes back into it.
      select: () => void browser.moveTo(row.target)
        .then((isThere) => { if (isThere) highlight(row.isParent ? `folder:${row.name}` : null); }),
      label: row.isParent ? `Up to ${row.target}` : `${row.name}${row.isAdded ? ', already added' : ''}`,
      content: (
        <>
          <Icon name={row.isParent ? 'arrow-up-s' : 'folder-6'} className="size-4 shrink-0 text-muted-foreground" />
          {row.isParent ? (
            <span className="flex min-w-0 flex-1 items-baseline gap-2">
              <span className="shrink-0">{'Up to'}</span>
              <MiddleTruncate value={row.target} className="min-w-0 font-mono typography-meta text-muted-foreground" />
            </span>
          ) : <span className="min-w-0 flex-1 truncate">{row.name}</span>}
          {row.isAdded ? <span className="shrink-0 typography-micro text-muted-foreground">{'Added'}</span> : null}
        </>
      ),
    });
  }

  const chosen = items.findIndex((item) => item.key === highlighted);
  const activeIndex = chosen >= 0 ? chosen : items.findIndex((item) => !picksFolder || item.kind === 'folder');
  const active: Item | undefined = items[activeIndex];
  React.useLayoutEffect(() => { activeRow.current?.scrollIntoView({ block: 'nearest' }); }, [active?.key]);

  // What the list area says without rows, or after the last folder.
  let notice: Message | undefined;
  const hasFolders = items.some((item) => item.kind === 'folder');
  if (step === 'source') {
    if (items.length === 0) notice = { text: 'Nothing matches. Type a folder path, or paste a Git URL.' };
  } else if (step === 'clone-url') {
    notice = !url.trim()
      ? { text: 'Paste the repository’s HTTPS or SSH URL, then press Enter to choose where it goes.' }
      : !repository
        ? { isProblem: true, text: 'This URL doesn’t name a repository.' }
        : { text: <>{'Clones as '}{mono(repository)}{'. Press Enter to choose where it goes.'}</> };
  } else if (step === 'new-name') {
    notice = !newName
      ? { text: 'Name the project, then press Enter to choose where it goes.' }
      : newNameProblem
        ? { isProblem: true, text: newNameProblem }
        : { text: <>{'Press Enter to choose where '}{mono(newName)}{' goes.'}</> };
  } else if (browser.error === 'not-found') {
    // The other steps say so above the list.
    if (step === 'folder') notice = { text: 'This folder doesn’t exist yet. Adding it creates it.' };
  } else if (browser.error) {
    const needsAccess = browser.error === 'os-permission';
    notice = {
      isProblem: true,
      text: needsAccess ? 'PiChamber needs access to this folder.' : 'Couldn’t read this folder.',
      actions: (
        <>
          {needsAccess && browser.canGrantAccess ? (
            <Button size="xs" onClick={() => void browser.browse()} disabled={browser.isPicking}>{'Grant access'}</Button>
          ) : null}
          <Button variant="outline" size="xs" onClick={() => void browser.retry()}>{'Try again'}</Button>
        </>
      ),
    };
  } else if (!hasFolders && browser.isSettled) {
    notice = {
      text: !browser.typedName
        ? 'No folders in here.'
        : step === 'folder'
          ? <>{'No folder named '}{mono(browser.typedName)}{' here. Adding it creates it.'}</>
          : 'No folders match.',
    };
  } else if (!hasFolders && browser.isSlow) {
    notice = { text: 'Loading folders…' };
  }

  const value = { source: filter, 'clone-url': url, 'new-name': name }[step as string] ?? browser.query;
  const change = (next: string) => {
    highlight(null);
    if (step === 'clone-url') return setUrl(next);
    if (step === 'new-name') return setName(next);
    if (picksFolder) return browser.type(withSlashes(next).replace(/\/{2,}/g, '/'));
    const typed = next.trimStart();
    const isUrl = GIT_URL.test(typed);
    if (!isUrl && !PATH.test(typed)) return setFilter(next);
    setFilter('');
    if (isUrl) setUrl(typed);
    else browser.type(typed === '~' ? '~/' : withSlashes(typed));
    goTo(isUrl ? 'clone-url' : 'folder');
  };

  const handleKeyDown = (event: React.KeyboardEvent) => {
    if (event.nativeEvent.isComposing) return;
    const move = { ArrowDown: 1, ArrowUp: -1 }[event.key];
    if (move && items.length > 0) {
      highlight(items[Math.min(items.length - 1, Math.max(0, activeIndex + move))].key);
    } else if (event.key === 'Enter') {
      if (active && !isPending && !(picksFolder && isFinishKey(event))) active.select();
      else act();
    } else if (event.key === 'Tab' && !event.shiftKey && active?.kind === 'folder') {
      active.select();
    } else if (event.key === 'Backspace' && value === '' && back) {
      goBack();
    } else {
      return;
    }
    event.preventDefault();
  };

  // Key hints say what the keys do right now. A finishing button carries its
  // own shortcut, so beside it they only explain the list.
  const hints: KeyHint[] = [];
  if (items.length > 1) hints.push({ keys: ['↑', '↓'], label: 'Navigate' });
  if (active) hints.push({ keys: ['↵'], label: step === 'source' ? 'Select' : active.kind === 'toggle' ? 'Toggle' : 'Open' });
  else if (action) hints.push({ keys: ['↵'], label: action.verb });
  if (back && value === '') hints.push({ keys: ['⌫'], label: 'Back' });
  hints.push({ keys: ['Esc'], label: 'Close', onSelect: onClose });

  return (
    <>
      <DialogDescription className="sr-only">{description}</DialogDescription>
      <div className="flex h-12 shrink-0 items-center gap-2 border-b border-border/60 pl-2.5 pr-2">
        {back ? (
          <>
            <Button
              variant="ghost"
              size="icon"
              className="size-7 shrink-0"
              onMouseDown={keepFocus}
              onClick={goBack}
              disabled={isPending}
              aria-label="Back"
              title="Back"
            >
              <Icon name="arrow-left-s" className="size-4" />
            </Button>
            <span className="flex shrink-0 items-center gap-2 typography-ui-label font-medium text-foreground" aria-hidden="true">
              {task}
              <span className="h-4 w-px bg-border" />
            </span>
          </>
        ) : (
          <span className="flex size-7 shrink-0 items-center justify-center text-muted-foreground">
            <Icon name="folder-add" className="size-4" />
          </span>
        )}
        <input
          ref={inputRef}
          value={value}
          onChange={(event) => change(event.target.value)}
          onKeyDown={handleKeyDown}
          readOnly={isPending}
          aria-busy={isPending || undefined}
          aria-label={label}
          placeholder={placeholder}
          role="combobox"
          aria-expanded={items.length > 0}
          aria-controls={listId}
          aria-autocomplete="list"
          aria-activedescendant={active ? `${listId}-${activeIndex}` : undefined}
          aria-invalid={(notice?.isProblem && !picksFolder) || undefined}
          spellCheck={false}
          autoComplete="off"
          autoCorrect="off"
          autoCapitalize="off"
          className={cn(
            'min-w-0 flex-1 text-foreground outline-none placeholder:text-muted-foreground typography-markdown md:typography-ui-label',
            // Past the source list the field is something you type into, so it
            // looks like a field rather than a breadcrumb.
            back ? 'h-8 rounded-md border border-[var(--interactive-border)] bg-[var(--surface-muted)] px-2' : 'h-full bg-transparent',
            (picksFolder || step === 'clone-url') && 'font-mono',
          )}
        />
        {action ? (
          <Button variant="solid" size="sm" className="shrink-0 gap-1.5" disabled={!canAct} onMouseDown={keepFocus} onClick={act}>
            {isPending ? action.pendingVerb : action.verb}
            {canAct && !isMobile ? (
              <span className="flex items-center gap-0.5">
                {(active ? FINISH_KEYS : ['↵']).map((key) => (
                  <Kbd key={key} className="border-current/30 bg-transparent text-current">{key}</Kbd>
                ))}
              </span>
            ) : null}
          </Button>
        ) : null}
      </div>

      {outcome ? (
        <div className="flex flex-col gap-1 border-b border-border/60 px-4 py-2 typography-ui-label text-muted-foreground">
          {/* The answer from the step before stays editable, beside where it ends up. */}
          {step === 'new-location' ? (
            <label className="flex min-w-0 items-center gap-2">
              <span className="shrink-0">{'Name'}</span>
              <input
                aria-label="Name"
                value={name}
                onChange={(event) => setName(event.target.value)}
                onKeyDown={(event) => { if (event.key === 'Enter' && !event.nativeEvent.isComposing) act(); }}
                spellCheck={false}
                autoComplete="off"
                disabled={isPending}
                className="h-7 min-w-0 flex-1 rounded-md border border-[var(--interactive-border)] bg-[var(--surface-elevated)] px-1.5 font-mono text-foreground outline-none focus-visible:border-[var(--interactive-focus)] focus-visible:ring-2 focus-visible:ring-primary/30"
              />
            </label>
          ) : null}
          <p className={cn('flex min-w-0 items-baseline gap-1.5', outcome.isProblem && 'text-[var(--status-error)]')}>
            <span className="shrink-0">{outcome.text}</span>
            {outcome.path ? <MiddleTruncate value={outcome.path} className="min-w-0 font-mono text-foreground" /> : null}
          </p>
          {step === 'clone-location' ? (
            <p className="flex min-w-0 items-baseline gap-1.5">
              <span className="shrink-0">{'From'}</span>
              <MiddleTruncate value={url.trim()} className="min-w-0 font-mono text-foreground" />
              <button
                type="button"
                onClick={goBack}
                disabled={isPending}
                aria-label="Change the repository URL"
                className="ml-auto shrink-0 rounded px-1 underline-offset-2 hover:text-foreground hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/50 disabled:pointer-events-none disabled:opacity-50"
              >
                {'Change'}
              </button>
            </p>
          ) : null}
        </div>
      ) : null}
      {failure ? (
        <p role="alert" className="border-b border-border/60 px-4 py-2 typography-meta text-[var(--status-error)] text-pretty">{failure}</p>
      ) : null}

      <div className="min-h-0 overflow-y-auto overscroll-contain sm:max-h-[min(24rem,52vh)]">
        {items.length > 0 ? (
          <div id={listId} role="listbox" aria-label={picksFolder ? 'Folders' : 'Sources'} className="flex flex-col gap-px p-1.5">
            {items.map((item, index) => {
              const isActive = index === activeIndex;
              return (
                <React.Fragment key={item.key}>
                  {/* The field keeps focus while the arrow keys pick, so a row is an option it
                      points at, not a focus stop. The highlight shows only while focus is in the
                      dialog: on a touch screen with the keyboard down it would read as a choice.
                      In a folder list it is a light fill, so it never outranks the outcome above. */}
                  <div
                    ref={isActive ? activeRow : undefined}
                    id={`${listId}-${index}`}
                    role="option"
                    aria-selected={isActive}
                    aria-checked={item.checked}
                    aria-label={item.label}
                    onMouseMove={isActive ? undefined : () => highlight(item.key)}
                    onMouseDown={keepFocus}
                    onClick={item.select}
                    className={cn(
                      'flex w-full cursor-pointer select-none items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left typography-ui-label text-foreground',
                      item.kind === 'source' && 'py-2',
                      !isActive
                        ? 'hover:bg-interactive-hover/60'
                        : picksFolder
                          ? 'group-focus-within/palette:bg-interactive-hover'
                          : 'group-focus-within/palette:bg-interactive-selection group-focus-within/palette:text-interactive-selection-foreground',
                    )}
                  >
                    {item.content}
                  </div>
                  {item.kind === 'toggle' && items.length > 1 ? <div role="presentation" className="mx-2.5 my-1 h-px bg-border/60" /> : null}
                </React.Fragment>
              );
            })}
          </div>
        ) : null}
        {notice ? (
          <div className={cn('flex flex-col items-center gap-3 px-6 text-center', items.length > 0 ? 'pb-6 pt-3' : 'py-8')}>
            <p className={cn('typography-meta text-balance', notice.isProblem ? 'text-[var(--status-error)]' : 'text-muted-foreground')}>
              {notice.text}
            </p>
            {notice.actions ? <div className="flex items-center gap-2">{notice.actions}</div> : null}
          </div>
        ) : null}
      </div>

      {!isMobile || picksFolder ? (
        <div className="flex min-h-10 shrink-0 items-center justify-between gap-3 border-t border-border/60 bg-[var(--surface-muted)]/40 px-3 py-2 typography-micro text-muted-foreground">
          {isMobile ? <span /> : <KeyHints hints={hints} />}
          {picksFolder ? (
            <span className="flex shrink-0 items-center gap-3">
              <label className="flex cursor-pointer items-center gap-1.5">
                <Checkbox checked={browser.showHidden} onChange={browser.setShowHidden} ariaLabel="Show hidden folders" />
                {'Hidden'}
              </label>
              <Button
                variant="ghost"
                size="xs"
                disabled={isPending || browser.isPicking}
                onMouseDown={keepFocus}
                onClick={() => void browser.browse()}
                title="Pick a folder with the system dialog"
              >
                {browser.isPicking ? 'Opening…' : 'Browse…'}
              </Button>
            </span>
          ) : null}
        </div>
      ) : null}
    </>
  );
};

export const DirectoryExplorerDialog: React.FC<{ open: boolean; onOpenChange: (open: boolean) => void }> = ({ open, onOpenChange }) => {
  const { isMobile, isTablet } = useDeviceInfo();
  const inputRef = React.useRef<HTMLInputElement>(null);
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        showCloseButton={false}
        initialFocus={isMobile || isTablet ? false : inputRef}
        // Anchored near the top: when the list grows, only the bottom edge moves.
        className="group/palette mt-[max(env(safe-area-inset-top),0.25rem)] max-h-[calc(100%-0.5rem)] w-full max-w-xl gap-0 self-start overflow-hidden rounded-2xl p-0 sm:mt-[10vh] sm:max-h-[80vh]"
      >
        <DialogTitle className="sr-only">{'Add folder'}</DialogTitle>
        <AddFolder inputRef={inputRef} onClose={() => onOpenChange(false)} />
      </DialogContent>
    </Dialog>
  );
};
