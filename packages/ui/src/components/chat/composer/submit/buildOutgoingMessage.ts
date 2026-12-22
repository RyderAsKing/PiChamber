/** Assembling what the composer actually sends. */

import type { AttachedFile } from '@/stores/types/sessionTypes';
import { toServerFileUrl } from '../attachments/filePaths';
import { collectKnownTokenNames } from '../language/prefixTokens';

/** Resolve inline `/skill:name` tokens against the authoritative skill registry.
 * Bare `/name` is never a skill invocation: Pi SDK 0.84.1 only expands skills
 * when input starts with `/skill:<skill-name>`. Inline mentions mid-sentence
 * are not expanded by Pi (only a leading `/skill:name` is), so the collected
 * names become a synthetic hint for the model. */
const collectInlineSkillMentions = (text: string, skillNames: Set<string>): string[] => {
    if (skillNames.size === 0) return [];
    const canonicalByLower = new Map<string, string>();
    for (const name of skillNames) {
        const lower = name.toLowerCase();
        if (!canonicalByLower.has(lower)) canonicalByLower.set(lower, name);
    }
    // Scan generous `/` tokens (including `skill:name` and extension suffixes),
    // then keep only the `skill:<name>` form whose bare name exists.
    const invocationByLower = new Set<string>();
    for (const name of canonicalByLower.keys()) invocationByLower.add(`skill:${name}`);
    const matched = collectKnownTokenNames(text, '/', invocationByLower);
    const seen = new Set<string>();
    const resolved: string[] = [];
    for (const invocation of matched) {
        const bare = invocation.slice('skill:'.length);
        const canonical = canonicalByLower.get(bare.toLowerCase()) ?? bare;
        const key = canonical.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        resolved.push(canonical);
    }
    return resolved;
};

const buildSkillMentionInstruction = (skillNames: string[]): string | null => {
    if (skillNames.length === 0) return null;
    const formatted = skillNames.map((name) => `/skill:${name}`).join(', ');
    return `The user explicitly mentioned these skills in their message: ${formatted}. Use the corresponding skill tool when it is relevant to accomplishing the user's request.`;
};

interface OutgoingPart {
    text: string;
    attachments?: AttachedFile[];
    /** Synthetic parts are context for the model, not shown as user content. */
    synthetic?: boolean;
}

/** The files as they travel: one that is on the server goes as its `file://` URL. */
export const attachmentsForSend = (files: readonly AttachedFile[] = []): AttachedFile[] => files.map((file) => ({
    ...file,
    dataUrl: file.source === 'server' && file.serverPath ? toServerFileUrl(file.serverPath) : file.dataUrl,
}));

/** What a send carries: the message, its files, and context for the model that is never user-visible content. */
export function buildOutgoingMessage({ text, attachments, syntheticTexts, skillNames }: {
    text: string;
    attachments: readonly AttachedFile[] | undefined;
    /** Context produced elsewhere (conflict resolution, and such). */
    syntheticTexts: readonly string[];
    skillNames: Set<string>;
}): { primaryText: string; primaryAttachments: AttachedFile[]; additionalParts: OutgoingPart[]; isEmpty: boolean } {
    const primaryAttachments = attachmentsForSend(attachments);
    const skillInstruction = buildSkillMentionInstruction(collectInlineSkillMentions(text, skillNames));
    const additionalParts = [...syntheticTexts, ...(skillInstruction ? [skillInstruction] : [])]
        .map((context) => ({ text: context, synthetic: true }));
    return {
        primaryText: text,
        primaryAttachments,
        additionalParts,
        isEmpty: !text && primaryAttachments.length === 0 && additionalParts.length === 0,
    };
}
