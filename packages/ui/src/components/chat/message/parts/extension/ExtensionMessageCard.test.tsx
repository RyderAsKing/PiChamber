import { describe, expect, mock, test } from 'bun:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

// Item tiles load provider logos through Vite's import.meta.glob.
mock.module('@/hooks/useProviderLogo', () => ({
    useProviderLogo: () => ({ src: null, onError: () => {}, hasLogo: false }),
}));

mock.module('../../../MarkdownRenderer', () => ({
    MarkdownRenderer: (props: { content?: unknown }) => {
        const text = typeof props.content === 'string' ? props.content : '';
        return React.createElement('div', { 'data-markdown-content': 'true' }, text);
    },
}));

const { ExtensionMessageCard } = await import('./ExtensionMessageCard');

const renderCard = (props: Partial<Parameters<typeof ExtensionMessageCard>[0]>) => renderToStaticMarkup(
    <ExtensionMessageCard messageId="m1" {...props} />,
);

describe('ExtensionMessageCard', () => {
    test('renders a progress card with label and percent', () => {
        const markup = renderCard({
            customType: 'pichamber.ui',
            data: { component: 'progress', props: { label: 'Indexing', value: 40, max: 200 } },
        });
        expect(markup).toContain('Indexing');
        expect(markup).toContain('20%');
        expect(markup).toContain('progressbar');
    });

    test('draws a card of blocks: its rows as a list, with their states', () => {
        const markup = renderCard({
            customType: 'pichamber.card',
            data: {
                title: 'Parallel of 2',
                blocks: [{
                    component: 'items',
                    props: {
                        layout: 'cards',
                        items: [
                            { id: 'a', title: 'scout', number: 1, status: { state: 'done' } },
                            { id: 'b', title: 'reviewer', number: 2, status: { state: 'failed' } },
                        ],
                    },
                }],
            },
        });
        expect(markup).toContain('<h3');
        expect(markup).toContain('Parallel of 2');
        expect(markup).toContain('aria-label="scout, 1: Done"');
        expect(markup).toContain('aria-label="reviewer, 2: Failed"');
        // Rows, not cards inside the card.
        expect(markup).not.toContain('grid-cols-[repeat(auto-fill');
    });

    test('renders kv rows and badges with tones', () => {
        const markup = renderCard({
            customType: 'pichamber.ui',
            data: {
                title: 'Explore',
                component: 'kv',
                props: { rows: [{ label: 'Files', value: '12', tone: 'info' }] },
            },
        });
        expect(markup).toContain('Explore');
        expect(markup).toContain('Files');
        expect(markup).toContain('12');

        const badges = renderCard({
            customType: 'pichamber.ui',
            data: { component: 'badges', props: { items: [{ label: 'passing', tone: 'success' }] } },
        });
        expect(badges).toContain('passing');
    });

    test('renders action buttons bound to the session', () => {
        const markup = renderCard({
            sessionId: 'sess-1',
            customType: 'pichamber.ui',
            data: {
                component: 'markdown',
                props: { body: 'Done' },
                actions: [{ label: 'Reindex', command: 'explore-reindex' }],
            },
        });
        expect(markup).toContain('Reindex');
    });

    test('falls back to a card with collapsed details for non-GUI extension content', () => {
        const markup = renderCard({
            customType: 'my-extension',
            text: 'Status update',
            details: { count: 3 },
        });
        expect(markup).toContain('my-extension');
        expect(markup).toContain('Status update');
        expect(markup).toContain('Details');
        expect(markup).toContain('aria-expanded="false"');
        expect(markup).not.toContain('&quot;count&quot;: 3');
    });
});
