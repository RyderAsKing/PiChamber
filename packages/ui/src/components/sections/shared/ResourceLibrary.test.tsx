import { mount, settle, wholePage } from '@/test-kit/page';
import { beforeEach, describe, expect, mock, test } from 'bun:test';
import { piClient } from '@/lib/pi/client';
import { usePromptTemplatesStore } from '@/stores/usePromptTemplatesStore';
import { useSkillsStore } from '@/stores/useSkillsStore';
import { useSnippetsStore } from '@/stores/useSnippetsStore';

let directory: string | undefined;
mock.module('@/hooks/useEffectiveDirectory', () => ({ useEffectiveDirectory: () => directory }));
mock.module('@/components/chat/MarkdownRenderer', () => ({ MarkdownRenderer: ({ content }: { content: string }) => <article>{content}</article> }));
const said: string[] = [];
const say = (text: string) => { said.push(text); };
mock.module('@/components/ui', () => ({ toast: { success: say, error: say, info: say, warning: say } }));

const { SnippetsPage } = await import('../snippets/SnippetsPage');
const { PromptTemplatesPage } = await import('../prompt-templates/PromptTemplatesPage');
const { SkillsPage } = await import('../skills/SkillsPage');

interface Entry { id: string; name: string; content: string; description?: string; aliases?: string[]; scope?: string; location?: string; editable?: boolean }

/** The server's snippets, prompts and skills, and the answer it gives changes to prompts. */
let server: { snippets: Entry[]; prompts: Entry[]; skills: Entry[]; deferred: boolean; refuses?: boolean };
const change = (list: 'snippets' | 'prompts' | 'skills') => {
  const answer = () => structuredClone(server) as never;
  return {
    create: async (entry: Omit<Entry, 'id'>) => {
      server[list].push({ editable: true, ...entry, id: `${list}/${entry.name}` });
      return answer();
    },
    update: async (id: string, changes: Partial<Entry>) => {
      if (server.refuses) throw new Error('No');
      const kept = Object.fromEntries(Object.entries(changes).map(([key, value]) => [key, typeof value === 'string' ? value.trim() : value]));
      server[list] = server[list].map((entry) => (entry.id === id ? { ...entry, ...kept } : entry));
      return answer();
    },
    remove: async (id: string) => {
      server[list] = server[list].filter((entry) => entry.id !== id);
      return answer();
    },
    answer: async () => answer(),
  };
};
Object.assign(piClient, {
  listSnippets: change('snippets').answer,
  createSnippet: change('snippets').create,
  updateSnippet: change('snippets').update,
  deleteSnippet: change('snippets').remove,
  listResources: change('prompts').answer,
  createPromptTemplate: change('prompts').create,
  updatePromptTemplate: change('prompts').update,
  deletePromptTemplate: change('prompts').remove,
  updateResource: ({ resourceId, content }: { resourceId: string; content: string }) => change('skills').update(resourceId, { content }),
});

beforeEach(() => {
  directory = '/work';
  said.length = 0;
  server = {
    snippets: [
      { id: 's1', name: 'tone', content: 'Write plainly.', aliases: ['voice'], scope: 'project' },
      { id: 's2', name: 'checks', content: 'Run the tests.', description: 'Before a commit', scope: 'global' },
    ],
    prompts: [
      { id: 'p1', name: 'review', content: 'Review $1', location: 'global', editable: true },
      { id: 'p2', name: 'packaged', content: 'From a package', location: 'package' },
    ],
    skills: [
      { id: 'k1', name: 'charts', content: 'Draw charts.', location: 'package' },
      { id: 'k2', name: 'deploy', content: 'Ship it.', description: 'Releases', location: 'project', editable: true },
    ],
    deferred: false,
  };
  for (const store of [useSnippetsStore, usePromptTemplatesStore, useSkillsStore]) store.getState().resetForRuntimeSwitch();
});

const open = async (Page: React.ComponentType) => {
  const page = await mount(<Page />);
  await settle();
  return page;
};

describe('the list', () => {
  test.each([
    [SnippetsPage, 'snippets', ['checks snippet, global', 'tone snippet, project'], 'voice', 'tone snippet, project'],
    [PromptTemplatesPage, 'prompt templates', ['packaged prompt, package, read-only', 'review prompt, global'], 'Review $1', 'review prompt, global'],
    [SkillsPage, 'skills', ['deploy skill, project', 'charts skill, package'], 'releases', 'deploy skill, project'],
  ])('%p finds items by their text and by scope', async (Page, plural, cards, query, hit) => {
    const page = await open(Page);
    const shown = () => page.select('button').map((button) => button.getAttribute('aria-label') ?? '').filter((label) => label.includes(','));
    expect(shown()).toEqual(cards);

    await page.type(`Search ${plural}`, query);
    expect(shown()).toEqual([hit]);
    await page.type(`Search ${plural}`, 'zzz');
    expect(page.text()).toContain(`No ${plural} match “zzz”.`);
    await page.click('Clear filters');
    await page.click(`${hit.endsWith('project') ? 'Project' : 'Global'} 1`);
    expect(shown()).toEqual([hit]);
  });

  test('says when there is nothing, and shows what a refresh finds', async () => {
    server.snippets = [];
    const page = await open(SnippetsPage);
    expect(page.text()).toContain('No snippets yet');
    server.snippets = [{ id: 's3', name: 'late', content: 'Hi', scope: 'global' }];
    await page.click('Refresh snippets');
    await settle();
    expect(page.has('late snippet, global')).toBe(true);
  });
});

describe('the editor', () => {
  test.each([
    [SnippetsPage, 'New snippet', 'Create snippet', 'Snippet', 'snippets', '#my-text', 'Snippet created'],
    [PromptTemplatesPage, 'New prompt', 'Create prompt', 'Prompt', 'prompts', '/my-text', 'Prompt /my-text created'],
  ] as const)('%p makes one, and names it so chat can call it', async (Page, start, create, noun, list, called, done) => {
    const page = await open(Page);
    await page.click(start);
    await page.type('Name', 'my text!');
    await page.type(`${noun} content`, 'Hello');
    await page.click(create);
    expect(said).toEqual([`${noun} name may only contain letters, numbers, dashes and underscores`]);
    await page.type('Name', 'my text');
    await page.click(create);
    await settle();
    expect(server[list].at(-1)).toMatchObject({ name: 'my-text', content: 'Hello' });
    expect(said.at(-1)).toBe(done);
    expect(page.has(called)).toBe(true);
  });

  test.each([
    [SnippetsPage, 'tone snippet, project', 'snippets', 's1', '#tone', 'Snippet deleted'],
    [PromptTemplatesPage, 'review prompt, global', 'prompts', 'p1', '/review', 'Prompt template deleted'],
  ] as const)('%p saves a change over a refresh, then deletes after asking', async (Page, card, list, id, called, deleted) => {
    const page = await open(Page);
    await page.click(card);
    expect(page.has('No changes')).toBe(true);
    await page.type('Description', 'Better');
    await settle(() => (Page === SnippetsPage ? useSnippetsStore.getState().loadSnippets('/work') : usePromptTemplatesStore.getState().loadPrompts('/work')));
    await page.click('Save changes');
    await settle();
    expect(server[list].find((entry) => entry.id === id)?.description).toBe('Better');
    expect(page.has('No changes')).toBe(true);

    await page.click('Delete');
    await settle();
    expect(wholePage.text()).toContain(`This will permanently delete ${called}.`);
    await wholePage.click(wholePage.all('Delete').at(-1)!);
    await settle();
    expect(server[list].some((entry) => entry.id === id)).toBe(false);
    expect(said.at(-1)).toBe(deleted);
  });

  test.each([
    [SnippetsPage, 'tone snippet, project'],
    [PromptTemplatesPage, 'review prompt, global'],
  ] as const)('%p has nothing left to save once the server took a change without its spaces', async (Page, card) => {
    const page = await open(Page);
    await page.click(card);
    server.refuses = true;
    for (const [status, shown] of [['refused', 'Unsaved changes'], ['saved', 'No changes']] as const) {
      await page.type('Description', ' ');
      await page.click('Save changes');
      await settle();
      expect([status, page.has(shown)]).toEqual([status, true]);
      server.refuses = false;
    }
    await page.type('Description', ' x');
    expect(page.has('Unsaved changes')).toBe(true);
  });

  test('refuses aliases chat could not call, and a project snippet with no project', async () => {
    const page = await open(SnippetsPage);
    await page.click('tone snippet, project');
    for (const [aliases, problem] of [
      ['a b c d e f g h i j k', 'Snippets support at most 10 aliases'],
      ['fine, not/fine', 'Aliases may only contain letters, numbers, dashes and underscores'],
    ] as const) {
      await page.type('Aliases', aliases);
      await page.click('Save changes');
      expect(said.at(-1)).toBe(problem);
    }
    directory = undefined;
    await page.render(<SnippetsPage />);
    await page.type('Aliases', 'voice, plain');
    await page.click('Save changes');
    expect(said.at(-1)).toBe('Project snippets need an active project directory');
    expect(server.snippets[0]?.aliases).toEqual(['voice']);
  });

  test('says when Pi applies a prompt later', async () => {
    server.deferred = true;
    const page = await open(PromptTemplatesPage);
    await page.click('review prompt, global');
    await page.type('Description', 'Later');
    await page.click('Save changes');
    await settle();
    expect(said.at(-1)).toContain('Prompt /review');
    expect(said.at(-1)).not.toContain('updated');
  });

  test('shows a packaged prompt without a form', async () => {
    const page = await open(PromptTemplatesPage);
    await page.click('packaged prompt, package, read-only');
    expect(page.text()).toContain('cannot be edited');
    expect(page.select('article').map((element) => element.textContent)).toEqual(['From a package']);
    expect(page.has('Save changes')).toBe(false);
  });

  test('a skill is edited only where Pi allows it', async () => {
    const page = await open(SkillsPage);
    await page.click('charts skill, package');
    expect(page.has('Edit')).toBe(false);
    await page.click('Back to skills');
    await page.click('deploy skill, project');
    await page.click('Edit');
    await page.click('Write');
    await page.type('Skill guide', 'Ship it twice.');
    await page.click('Save changes');
    await settle();
    expect(server.skills[1]?.content).toBe('Ship it twice.');
    expect(page.text()).toContain('Ship it twice.');
    expect(page.has('Save changes')).toBe(false);
  });
});
