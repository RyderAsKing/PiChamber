import { attachContext, useInputStore } from '@/sync/input-store';

/**
 * Links an issue or pull request in the composer: a reference line the user
 * reviews and sends themself, and a file with the link and the quoted context
 * from the server's `context` route.
 */
export const linkGitHubItemInComposer = (item: {
  kind: 'issue' | 'pr';
  number: number;
  title: string;
  url: string;
  contextText: string;
}): void => {
  const [label, name] = item.kind === 'pr' ? ['PR', 'pull request'] : ['Issue', 'issue'];
  const title = item.title.trim() || '(untitled)';
  useInputStore.getState().setPendingInputText(`${label} #${item.number}: ${title}`, 'append');
  attachContext(
    `${item.kind}-${item.number}.md`,
    `GitHub ${name} #${item.number}: ${title}\n${item.url}\n\n${item.contextText}`.trimEnd(),
  );
};
