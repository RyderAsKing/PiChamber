import { buildSkillHref } from '@/lib/messages/inlineMessageLinks';

// Native Pi skill invocations only: `/skill:name`. Bare `/name` is never a
// skill (it may be a prompt template or extension command), so it must not
// link to skill settings. Names allow dashes and underscores; matching stays
// case-sensitive against the authoritative registry via the caller-provided set.
const SKILL_TOKEN_PATTERN = /(^|\s)\/skill:([A-Za-z0-9][A-Za-z0-9_-]*)/g;

const FENCED_CODE_SEGMENT_PATTERN = /(```[\s\S]*?```|~~~[\s\S]*?~~~)/g;

// Code shows what was typed: Markdown escapes it, so escaping it here as well would show the entities.
const CODE_PATTERN = new RegExp([
    // A fence, or one left open to the end.
    /```[\s\S]*?```|~~~[\s\S]*?~~~/,
    /(?:^|\n) {0,3}(?:```(?![\s\S]*```)|~~~(?![\s\S]*~~~))[\s\S]*$/,
    // Lines indented after an empty one.
    /(?:^|\n[ \t]*\n)(?: {4}|\t)[^\n]*(?:\n(?: {4}|\t)[^\n]*)*/,
    // Backticks within one paragraph.
    /(`+)(?!`)(?:(?!\n[ \t]*\n)[\s\S])*?[^`]\1(?!`)/,
].map(({ source }) => source).join('|'), 'g');

const mapText = (markdown: string, mapSegment: (segment: string) => string): string => {
    let mapped = '';
    let end = 0;
    for (const code of markdown.matchAll(CODE_PATTERN)) {
        mapped += mapSegment(markdown.slice(end, code.index)) + code[0];
        end = code.index + code[0].length;
    }
    return mapped + mapSegment(markdown.slice(end));
};

const escapeHtml = (text: string): string => {
    return text
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#x27;');
};

const mapNonFencedSegments = (markdown: string, mapSegment: (segment: string) => string): string => {
    return markdown
        .split(FENCED_CODE_SEGMENT_PATTERN)
        .map((segment, index) => (index % 2 === 1 ? segment : mapSegment(segment)))
        .join('');
};

// In Markdown a single "\n" is a soft break (rendered as a space). Users type plain
// text where each newline is meant literally, so convert soft breaks into hard breaks
// (two trailing spaces) outside of fenced code blocks, where newlines are already literal.
const applyHardLineBreaks = (markdown: string): string => {
    return mapNonFencedSegments(markdown, (segment) => segment.replace(/ *\n/g, '  \n'));
};

export const prepareUserMarkdownContent = ({
    textContent,
    skillNames,
}: {
    textContent: string;
    skillNames: ReadonlySet<string>;
}): string => {
    const content = mapText(textContent, (text) => (
        escapeHtml(text).replace(SKILL_TOKEN_PATTERN, (match, prefix: string, skillName: string) => {
            if (!skillNames.has(skillName)) return match;
            return `${prefix}[/skill:${skillName}](${buildSkillHref(skillName)})`;
        })
    ));

    // Preserve user newlines (markdown soft breaks would otherwise collapse to spaces)
    return applyHardLineBreaks(content);
};
