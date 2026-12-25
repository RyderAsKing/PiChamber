import type { ToolPart } from '@/lib/chat/types';
import { subagentLaunchCount } from '@/lib/chat/subagentCall';
import { getToolInput, getToolPath, isFileEditTool, isShellTool, normalizeToolName } from '@/lib/chat/tools';
import type { TurnActivityRecord } from './types';

export interface TurnActivitySummary {
    /** Distinct files read; calls without a path count once each. */
    filesRead: number;
    /** Distinct files edited or written; calls without a path count once each. */
    filesEdited: number;
    commands: number;
    searches: number;
    /** Children started; a `subagent` call that starts none (guide, list, status) or fails is another tool. */
    subagents: number;
    /** Tools that are not Pi's own. */
    otherTools: number;
    failed: number;
}

const SEARCH_TOOLS = new Set(['grep', 'find', 'ls']);

/**
 * Counts what a turn did, from its tool calls, for the one-line summary beside
 * `Worked for`. Reasoning and progress text are not counted. Files are counted
 * by path so re-reading or re-editing one file reads as one.
 */
export function summarizeTurnActivity(activityParts: readonly TurnActivityRecord[]): TurnActivitySummary {
    const read = new Set<string>();
    const edited = new Set<string>();
    const summary = { commands: 0, searches: 0, subagents: 0, otherTools: 0, failed: 0 };

    for (const { kind, part: activityPart, id } of activityParts) {
        if (kind !== 'tool') continue;
        const part = activityPart as ToolPart;
        const name = normalizeToolName(part.tool);
        const failed = part.state?.status === 'error';
        const file = getToolPath(part) || `unnamed ${id}`;
        if (failed) summary.failed += 1;

        if (name === 'read') read.add(file);
        else if (isFileEditTool(name)) edited.add(file);
        else if (isShellTool(name)) summary.commands += 1;
        else if (SEARCH_TOOLS.has(name)) summary.searches += 1;
        else {
            const started = name === 'subagent' && !failed ? subagentLaunchCount(getToolInput(part)) : 0;
            summary.subagents += started;
            if (started === 0) summary.otherTools += 1;
        }
    }
    return { ...summary, filesRead: read.size, filesEdited: edited.size };
}

const count = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;

/** Count-first clauses in reading order. Empty when the turn used no tools. */
export function formatTurnActivityClauses(summary: TurnActivitySummary): string[] {
    const clauses: string[] = [];
    if (summary.filesRead > 0) clauses.push(`${count(summary.filesRead, 'file')} read`);
    if (summary.searches > 0) clauses.push(count(summary.searches, 'search', 'searches'));
    if (summary.filesEdited > 0) clauses.push(`${count(summary.filesEdited, 'file')} edited`);
    if (summary.commands > 0) clauses.push(count(summary.commands, 'command'));
    if (summary.subagents > 0) clauses.push(count(summary.subagents, 'sub-agent'));
    if (summary.otherTools > 0) clauses.push(count(summary.otherTools, clauses.length > 0 ? 'other tool' : 'tool'));
    return clauses;
}

/** The failure mark after the clauses, such as `1 error`. */
export const formatTurnActivityFailures = (failed: number): string => count(failed, 'error');
