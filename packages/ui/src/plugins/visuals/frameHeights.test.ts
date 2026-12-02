import { describe, expect, test } from 'bun:test';

import { pageHeightKey, rememberPageHeight, rememberedPageHeight } from './frameHeights';

describe('page heights', () => {
    test('a page opens at the height it reported last time', () => {
        const key = pageHeightKey('<h1>Report</h1>');
        expect(rememberedPageHeight(key)).toBeUndefined();
        rememberPageHeight(key, 420);
        expect(rememberedPageHeight(pageHeightKey('<h1>Report</h1>'))).toBe(420);
        expect(rememberedPageHeight(pageHeightKey('<h1>Other</h1>'))).toBeUndefined();
    });

    test('keeps the 200 pages shown most recently', () => {
        const first = pageHeightKey('page 0');
        rememberPageHeight(first, 100);
        for (let index = 1; index <= 200; index += 1) rememberPageHeight(pageHeightKey(`page ${index}`), 100 + index);
        expect(rememberedPageHeight(first)).toBeUndefined();
        expect(rememberedPageHeight(pageHeightKey('page 1'))).toBe(101);
        expect(rememberedPageHeight(pageHeightKey('page 200'))).toBe(300);
    });
});
