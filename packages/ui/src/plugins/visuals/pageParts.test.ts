import { describe, expect, test } from 'bun:test';

import { buildVisualDocument, type VisualTheme } from './document';
import { parsePageMarkdown } from './pageParts';

const THEME: VisualTheme = {
    colorScheme: 'dark', bg: '#000', surface: '#111', fg: '#fff', muted: '#999', border: '#333',
    accent: '#38f', font: 'sans-serif', mono: 'monospace', good: '#0f0', warn: '#fa0', bad: '#f33', series: ['#38f', '#38f', '#38f', '#38f', '#38f'],
};

describe('parsePageMarkdown', () => {
    test('reads headings, paragraphs, lists, quotes, rules and fenced code', () => {
        const blocks = parsePageMarkdown([
            '## Result',
            'Explored the repo and wrote',
            'the handoff.',
            '',
            '- one',
            '- two',
            '  continued',
            '1. first',
            '> quoted',
            '---',
            '```ts',
            'const x = 1;',
            '```',
        ].join('\n'));
        expect(blocks.map((block) => block.t)).toEqual(['h', 'p', 'ul', 'ol', 'quote', 'hr', 'pre']);
        expect(blocks[1]).toEqual({ t: 'p', c: ['Explored the repo and wrote the handoff.'] });
        expect(blocks[2]).toEqual({ t: 'ul', items: [['one'], ['two continued']] });
        expect(blocks[6]).toEqual({ t: 'pre', text: 'const x = 1;' });
    });

    test('reads inline code, bold, italic and links, and leaves snake_case alone', () => {
        const [paragraph] = parsePageMarkdown('Wrote `context.md` on **clean _main_** for some_file_name, see [docs](https://example.com).');
        expect(paragraph).toEqual({
            t: 'p',
            c: [
                'Wrote ', { t: 'code', text: 'context.md' }, ' on ',
                { t: 'strong', c: ['clean ', { t: 'em', c: ['main'] }] },
                ' for some_file_name, see ', { t: 'a', href: 'https://example.com', c: ['docs'] }, '.',
            ],
        });
    });
});

describe('extension page parts', () => {
    test('an extension page gets the parts, and every page the standard theme names', () => {
        const extension = buildVisualDocument({ html: '<pc-row heading="scout"></pc-row>', theme: THEME, allowNetwork: false, extension: { data: null, item: null } });
        expect(extension).toContain('pc-markdown');
        expect(extension).toContain('--color-text-primary:var(--pc-fg)');
        const visual = buildVisualDocument({ html: '<p>hi</p>', theme: THEME, allowNetwork: false });
        expect(visual).not.toContain('pc-markdown');
        expect(visual).toContain('--color-background-primary:var(--pc-bg)');
    });
});
