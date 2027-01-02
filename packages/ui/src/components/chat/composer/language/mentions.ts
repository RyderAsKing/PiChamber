/**
 * The composer's `@mention` grammar — the single source of truth for what an
 * `@token` means.
 *
 * Before this module the same rule was re-implemented four times inside
 * ChatInput.tsx with subtly different cleanup (highlighting, send-time
 * extraction, deletion, and the autocomplete trigger). Each new reference
 * type had to be taught to all four. Everything
 * that needs to know where mentions are now scans with `scanMentions` and
 * decides what they are with `isFileMention`.
 *
 * A mention is `@` at a token boundary followed by non-whitespace. The visible
 * span (`start`..`end`) covers the raw token including any punctuation that
 * merely brushes against it; `name` is that token cleaned of wrapping
 * punctuation, and is what gets matched against file paths.
 */

/**
 * Characters that may sit directly before `@`. Anything else (a letter, digit
 * or `/`) means the `@` belongs to the preceding word — an email address, a
 * scoped npm package, a path segment — and is not a mention.
 */
const MENTION_BOUNDARY_BEFORE = /[\s()[\]{}<>"'`,.;:]/;

/**
 * Punctuation that commonly wraps a mention and is never part of the name.
 * The two sets are deliberately symmetric: every bracket accepted before `@`
 * is also stripped from the tail, so `[@plan]` and `(@plan)` both reference
 * `plan`. The pre-unification rules allowed `[`/`{` in front but only stripped
 * `)` behind, which left `@plan]` as the resolved name.
 */
const LEADING_NOISE = /^[`"'<([{]+/;
const TRAILING_NOISE = /[)\]},.;:!?`"'>]+$/;

const MENTION_SCAN = /@([^\s]+)/g;

interface MentionToken {
    /** Offset of the `@`. */
    start: number;
    /**
     * Offset just past the reference itself — the `@` plus the cleaned name.
     * This is the span to highlight: in `see @a/b.ts, ok` the comma is
     * punctuation of the sentence, not part of the file being referenced.
     */
    end: number;
    /** The raw token including `@` and any brushing punctuation. */
    raw: string;
    /** The token with `@` and wrapping punctuation removed. */
    name: string;
}

/** True when `@` at `index` starts a mention rather than continuing a word. */
function isMentionBoundary(text: string, index: number): boolean {
    if (index <= 0) return true;
    return MENTION_BOUNDARY_BEFORE.test(text[index - 1]);
}

/** Strip the punctuation that wraps a mention without belonging to it. */
function cleanMentionName(rawName: string): string {
    return rawName
        .trim()
        .replace(LEADING_NOISE, '')
        .replace(TRAILING_NOISE, '');
}

/**
 * Find every `@mention` in `text`. Tokens whose name cleans away to nothing
 * (a bare `@`, `@...`) are skipped — there is nothing to reference.
 */
export function scanMentions(text: string): MentionToken[] {
    if (!text || !text.includes('@')) return [];

    const tokens: MentionToken[] = [];
    MENTION_SCAN.lastIndex = 0;
    let match: RegExpExecArray | null;

    while ((match = MENTION_SCAN.exec(text)) !== null) {
        const start = match.index;
        if (!isMentionBoundary(text, start)) continue;

        const rawName = match[1] ?? '';
        const name = cleanMentionName(rawName);
        if (!name) continue;

        // The cleaned name is a substring of the raw one, so its offset inside
        // the token is exactly how much leading noise was stripped.
        const nameStart = start + 1 + rawName.indexOf(name);

        tokens.push({
            start,
            end: nameStart + name.length,
            raw: match[0],
            name,
        });
    }

    return tokens;
}

/** What may follow a mentioned path: anything that does not make it the start of a longer name. */
const AFTER_MENTION = /^(?:$|\.(?![\p{L}\p{N}_])|[^\p{L}\p{N}_./\\@-])/u;

/**
 * `text` with each `@path` the user picked or dropped written as the plain
 * path. Pi's file tools take a leading `@` as part of the name (since 1.11),
 * so a model that repeats it would miss the file, or write a new one under an
 * `@src` folder. Only picked names: a typed `@scope/package` is not a file.
 */
export function mentionsAsPaths(text: string, confirmedMentions: ReadonlySet<string>): string {
    // The longest first: `notes @a.md` is one file, also when `a.md` was picked too.
    const paths = [...confirmedMentions].filter(Boolean).sort((a, b) => b.length - a.length);
    let result = '';
    let copied = 0;
    for (let at = text.indexOf('@'); at !== -1; at = text.indexOf('@', Math.max(at + 1, copied))) {
        if (!isMentionBoundary(text, at)) continue;
        const start = at + 1;
        const path = paths.find((name) => text.startsWith(name, start) && AFTER_MENTION.test(text.slice(start + name.length)));
        if (!path) continue;
        // `#sig.md` on its own would be read as the snippet `#sig`.
        result += text.slice(copied, at) + (path.startsWith('#') ? './' : '') + path;
        copied = start + path.length;
    }
    return result + text.slice(copied);
}

/**
 * A name looks like a file when it carries path structure (a separator or an
 * extension) or when the user confirmed it explicitly through the picker, a
 * drop, or a restored draft.
 */
export function isFileMention(name: string, confirmedMentions: ReadonlySet<string>): boolean {
    // HTML fragments are prompt text, never references. In particular, do not
    // interpret CSS syntax such as `@import</style>` as a local file path.
    return !/[<>]/.test(name) && (/[/\\.]/.test(name) || confirmedMentions.has(name));
}
