import { beforeEach, describe, expect, mock, test } from 'bun:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

mock.module('@/hooks/useProviderLogo', () => ({
    useProviderLogo: (providerId: string | null) => ({ src: providerId === 'anthropic' ? '/logos/anthropic.svg' : null, onError: () => {}, hasLogo: providerId === 'anthropic' }),
}));

// The frame reads the theme from the document; its page is tested with the
// document builder (plugins/visuals/document.test.ts). Here it shows what it got.
mock.module('./ExtensionFrame', () => ({
    ExtensionFrame: (props: { layout: string; html: string; item?: string | null; data?: unknown }) => React.createElement('div', {
        'data-frame': props.layout,
        'data-html': props.html,
        'data-item': props.item ?? '',
        'data-data': JSON.stringify(props.data ?? null),
    }),
}));

mock.module('@/components/chat/MarkdownRenderer', () => ({
    MarkdownRenderer: (props: { content?: unknown }) => React.createElement('div', { 'data-markdown-content': 'true' }, typeof props.content === 'string' ? props.content : ''),
}));

const { ExtensionBlocks } = await import('./ExtensionBlocks');
const { ExtensionToolView } = await import('./ExtensionToolView');
const { ExtensionPanelSurface } = await import('./ExtensionPanelSurface');
const { ExtensionPanelOpenerProvider } = await import('./ExtensionPanelOpener');
const { parseExtensionBlocks } = await import('@/lib/pi/extension-blocks');
const { getPiSessionStore } = await import('@/apps/pi-session-store');
const { useUIStore } = await import('@/stores/useUIStore');
const { createReducerPartMap } = await import('@/lib/pi/reducers/reducerTypes');

const CREW = { id: 'crew', title: 'Crew', blocks: [{ component: 'items' as const, layout: 'list' as const, items: [{ id: 'run-1', title: 'scout' }] }] };

// A loaded session, with the given live panels.
const loadSession = (sessionId: string, panels: (typeof CREW)[] = []) => {
    getPiSessionStore().getState().reducer.bySession.set(sessionId, {
        sessionId,
        directory: '/work',
        lastSequence: 0,
        lifecycle: 'idle',
        messages: new Map(),
        partOrder: new Map(),
        parts: createReducerPartMap(),
        toolsByCallId: new Map(),
        streamingMessages: new Set(),
        queue: { steering: 0, followUp: 0 },
        extensionStatuses: new Map(),
        extensionWidgets: new Map(),
        extensionPanels: new Map(panels.map((panel) => [panel.id, panel])),
        extensionDialogs: [],
        extensionNotices: [],
        extensionErrors: [],
    });
};

beforeEach(() => {
    getPiSessionStore().clear();
});

describe('ExtensionBlocks', () => {
    test('draws a run\'s steps: tools in mono, text, a failed mark and the working mark', () => {
        const blocks = parseExtensionBlocks([{
            component: 'steps',
            props: {
                steps: [
                    { kind: 'text', text: 'Looking at the test first.' },
                    { kind: 'tool', text: '$ npm test', state: 'failed' },
                    { kind: 'tool', text: 'read src/app.ts', state: 'working' },
                    { kind: 'tool', text: '  ' },
                    'A plain string reads as text',
                ],
            },
        }]);
        const markup = renderToStaticMarkup(<ExtensionBlocks blocks={blocks} sessionId="sess-1" messageId="m1" />);
        expect(markup.match(/<li/g)).toHaveLength(4);
        expect(markup).toContain('Looking at the test first.');
        expect(markup).toContain('aria-label="Failed"');
        expect(markup).toContain('aria-label="In progress"');
        expect(markup).toContain('A plain string reads as text');
        expect(markup.indexOf('font-mono')).toBeGreaterThan(-1);
    });

    test('draws sections, items, actions, and a placeholder for an unknown component', () => {
        const blocks = parseExtensionBlocks([
            {
                component: 'section',
                props: {
                    title: 'Working',
                    count: 1,
                    blocks: [{
                        component: 'items',
                        props: {
                            layout: 'cards',
                            items: [{ id: 'run-1', title: 'scout', description: 'Map the auth flow', status: { label: 'Working', tone: 'info' }, step: 'read src/auth.ts', progress: 0.5, meta: '0:42' }],
                        },
                    }],
                },
            },
            { component: 'actions', props: { actions: [{ label: 'Rerun', command: 'crew-rerun' }] } },
            { component: 'chart', props: {} },
        ]);
        const markup = renderToStaticMarkup(<ExtensionBlocks blocks={blocks} sessionId="sess-1" messageId="m1" />);
        expect(markup).toContain('Working');
        expect(markup).toContain('scout');
        expect(markup).toContain('Map the auth flow');
        expect(markup).toContain('read src/auth.ts');
        expect(markup).toContain('aria-valuenow="50"');
        expect(markup).toContain('Rerun');
        expect(markup).toContain('Needs a newer PiChamber to show &quot;chart&quot;');
        // No row opener given, so the card is not a button.
        expect(markup).not.toContain('<button type="button" aria-label="scout: Working"');
    });

    test('draws an item\'s tile, number and status icon', () => {
        const blocks = parseExtensionBlocks([{
            component: 'items',
            props: {
                layout: 'cards',
                items: [
                    { id: 'a', title: 'scout', number: 1, icon: { provider: 'anthropic' }, status: { state: 'done' } },
                    { id: 'b', title: 'tester', number: 2, icon: { provider: 'acme' }, status: { state: 'working' } },
                    { id: 'c', title: 'plain', icon: 'not-an-icon', status: { label: 'Queued', tone: 'info' } },
                ],
            },
        }]);
        const markup = renderToStaticMarkup(<ExtensionBlocks blocks={blocks} sessionId="sess-1" messageId="m1" />);
        expect(markup).toContain('src="/logos/anthropic.svg"');
        // A provider without a logo shows its first letter.
        expect(/uppercase[^"]*">a<\/span>/.test(markup)).toBe(true);
        expect(markup).toContain('aria-label="scout, 1: Done"');
        expect(markup).toContain('#oc-check');
        // Working draws the app's working mark and a shimmering word, never a spinner.
        expect(markup).toContain('data-working-mark');
        expect(markup).toContain('data-shimmer-text="Working"');
        expect(markup).not.toContain('animate-spin');
        // A status without a state keeps its dot; an unknown icon draws no tile.
        expect(markup).toContain('rounded-full bg-current');
        expect(markup.match(/rounded-lg border border-border\/60 bg-background/g)).toHaveLength(2);
    });

    test('rows with a detail view are buttons when the surface can open them', () => {
        const blocks = parseExtensionBlocks([{
            component: 'items',
            props: { items: [{ id: 'a', title: 'With detail', detail: [{ component: 'markdown', props: { body: 'x' } }] }, { id: 'b', title: 'Plain' }] },
        }]);
        const markup = renderToStaticMarkup(<ExtensionBlocks blocks={blocks} messageId="m1" onOpenItem={() => {}} />);
        expect(markup).toContain('aria-label="With detail"');
        expect(markup.match(/<button/g)?.length).toBe(1);
    });
});

describe('ExtensionToolView', () => {
    test('draws a tool result view with its header', () => {
        const part = {
            id: 'part-1',
            type: 'tool' as const,
            tool: 'crew',
            state: {
                status: 'running',
                metadata: { pichamber: { view: { title: 'Crew', meta: '1 working', blocks: [{ component: 'items', props: { items: [{ id: 'run-1', title: 'scout' }] } }] } } },
            },
        };
        const markup = renderToStaticMarkup(<ExtensionToolView part={part as never} sessionId="sess-1" directory="/work" />);
        expect(markup).toContain('data-extension-tool-view="crew"');
        expect(markup).toContain('Crew');
        expect(markup).toContain('1 working');
        expect(markup).toContain('scout');
        // No panel target, so no Open in panel.
        expect(markup).not.toContain('Open in panel');
    });

    test('links to the panel only while the session has it', () => {
        const part = {
            id: 'part-2',
            type: 'tool' as const,
            tool: 'crew',
            state: {
                status: 'completed',
                metadata: { pichamber: { view: { title: 'Crew', blocks: [{ component: 'items', props: { items: [{ id: 'run-1', title: 'scout' }] } }] }, open: { panel: 'crew' } } },
            },
        };
        loadSession('sess-live', [CREW]);
        expect(renderToStaticMarkup(<ExtensionToolView part={part as never} sessionId="sess-live" directory="/work" />)).toContain('Open in panel');
        loadSession('sess-gone');
        const markup = renderToStaticMarkup(<ExtensionToolView part={part as never} sessionId="sess-gone" directory="/work" />);
        expect(markup).toContain('scout');
        expect(markup).not.toContain('Open in panel');
    });

    test('has no Open in panel on phones, where its rows open the sheet', () => {
        const part = {
            id: 'part-3',
            type: 'tool' as const,
            tool: 'crew',
            state: {
                status: 'completed',
                metadata: { pichamber: { view: { title: 'Crew', blocks: [{ component: 'items', props: { items: [{ id: 'run-1', title: 'scout' }] } }] }, open: { panel: 'crew' } } },
            },
        };
        loadSession('sess-phone', [CREW]);
        // A static render reads a store's initial state, so the phone flag goes there.
        const initial = useUIStore.getInitialState();
        const wasMobile = initial.isMobile;
        initial.isMobile = true;
        try {
            const markup = renderToStaticMarkup(<ExtensionToolView part={part as never} sessionId="sess-phone" directory="/work" />);
            expect(markup).not.toContain('Open in panel');
            // The row is still a button that opens the panel at that run.
            expect(markup).toContain('aria-label="scout"');
        } finally {
            initial.isMobile = wasMobile;
        }
    });

    test('draws a page view in a frame that fits its page', () => {
        const part = {
            id: 'part-3',
            type: 'tool' as const,
            tool: 'board',
            state: { status: 'running', metadata: { pichamber: { view: { title: 'Board', html: '<p>Board</p>', data: { n: 1 } } } } },
        };
        const markup = renderToStaticMarkup(<ExtensionToolView part={part as never} sessionId="sess-1" directory="/work" />);
        expect(markup).toContain('data-frame="inline"');
        expect(markup).toContain('data-html="&lt;p&gt;Board&lt;/p&gt;"');
        expect(markup).toContain('data-data="{&quot;n&quot;:1}"');
    });

    test('draws nothing without a view', () => {
        const part = { id: 'p', type: 'tool' as const, tool: 'x', state: { status: 'completed', metadata: { results: [] } } };
        expect(renderToStaticMarkup(<ExtensionToolView part={part as never} sessionId="s" directory="/w" />)).toBe('');
    });
});

describe('ExtensionPanelSurface', () => {
    test('draws the live panel', () => {
        loadSession('sess-1', [CREW]);
        const markup = renderToStaticMarkup(<ExtensionPanelSurface sessionId="sess-1" panelId="crew" />);
        expect(markup).toContain('data-extension-panel="crew"');
        expect(markup).toContain('scout');
    });

    test('says a panel the loaded session does not have is not running there', () => {
        loadSession('sess-2');
        const markup = renderToStaticMarkup(<ExtensionPanelSurface sessionId="sess-2" panelId="crew" onClose={() => {}} />);
        expect(markup).toContain('Not running in this session');
        expect(markup).not.toContain('closed by its extension');
    });

    test('draws the badge above the list only where asked (the phone sheet)', () => {
        loadSession('sess-5', [{ ...CREW, badge: '1 working' } as typeof CREW]);
        expect(renderToStaticMarkup(<ExtensionPanelSurface sessionId="sess-5" panelId="crew" />)).not.toContain('1 working');
        expect(renderToStaticMarkup(<ExtensionPanelSurface sessionId="sess-5" panelId="crew" showBadge />)).toContain('1 working');
    });

    test('draws a page panel in a frame that fills it', () => {
        loadSession('sess-6', [{ id: 'board', title: 'Board', blocks: [], html: '<p>Board</p>', data: [1], badge: '2 open' } as unknown as typeof CREW]);
        const markup = renderToStaticMarkup(<ExtensionPanelSurface sessionId="sess-6" panelId="board" showBadge />);
        expect(markup).toContain('data-frame="fill"');
        expect(markup).toContain('2 open');
    });

    test('shows a page panel\'s badge and no Back bar while it lists', () => {
        loadSession('sess-7', [{ id: 'board', title: 'Board', blocks: [], html: '<p>Board</p>', data: [1], badge: '2 open' } as unknown as typeof CREW]);
        const markup = renderToStaticMarkup(<ExtensionPanelSurface sessionId="sess-7" panelId="board" showBadge />);
        // With a row open the Back bar replaces the badge; a static render
        // reads the selection store's initial state, so that case is checked
        // in the browser.
        expect(markup).not.toContain('aria-label="Back"');
        expect(markup).toContain('2 open');
    });

    test('draws nothing before the session is loaded', () => {
        expect(renderToStaticMarkup(<ExtensionPanelSurface sessionId="sess-unknown" panelId="crew" />)).toBe('');
    });
});

describe('open actions', () => {
    const blocks = parseExtensionBlocks([{ component: 'actions', props: { actions: [{ label: 'Open run', open: { panel: 'crew', item: 'run-1' } }] } }]);

    test('a saved button whose panel is not running says so and is disabled', () => {
        loadSession('sess-3');
        const markup = renderToStaticMarkup(
            <ExtensionPanelOpenerProvider sessionId="sess-3" directory="/work">
                <ExtensionBlocks blocks={blocks} sessionId="sess-3" messageId="m" />
            </ExtensionPanelOpenerProvider>,
        );
        expect(markup).toContain('Panel not running');
        expect(markup).toContain('disabled=""');
    });

    test('opens a running panel', () => {
        loadSession('sess-4', [CREW]);
        const markup = renderToStaticMarkup(
            <ExtensionPanelOpenerProvider sessionId="sess-4" directory="/work">
                <ExtensionBlocks blocks={blocks} sessionId="sess-4" messageId="m" />
            </ExtensionPanelOpenerProvider>,
        );
        expect(markup).toContain('Open run');
        expect(markup).not.toContain('disabled=""');
    });
});
