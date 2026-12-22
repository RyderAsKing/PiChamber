import React from 'react';
import type { Message } from '@/lib/chat/types';
import type { PiReducerMessagePart } from '@/lib/pi/event-reducer';
import { useSessionUIStore } from '@/sync/session-ui-store';
import { useSessionMessages, useSessionStatus } from '@/sync/sync-context';
import { usePiSessionSnapshot } from '@/sync/pi-session-context';
import { selectStreamingAssistantMessageId } from '@/sync/suspend-live-tail-records';
import { useCurrentSessionActivity } from './useSessionActivity';

interface ActiveAssistantModel {
    providerId: string;
    modelId: string;
}

/** What the turn is doing right now, in words. Generic text means nothing more specific is known. */
interface ActivityStatus {
    statusText: string;
    isGenericStatus: boolean;
}

export interface AssistantStatusSnapshot {
    /** The model that was asked for the reply being written. */
    activeModel: ActiveAssistantModel | null;
    working: {
        isWorking: boolean;
        statusText: string | null;
        isGenericStatus: boolean;
        retryInfo: { attempt?: number; next?: number } | null;
    };
}

const EMPTY_PI_PARTS = new Map<string, PiReducerMessagePart>();
const TOOLS_BY_STATUS_PHRASE: Record<string, string[]> = {
    'reading files': ['read', 'view', 'file_read', 'cat'],
    'editing files': [
        'write', 'create', 'file_write', 'edit', 'multiedit', 'apply_patch', 'str_replace', 'str_replace_based_edit_tool',
    ],
    'executing commands': ['bash', 'shell', 'cmd', 'terminal'],
    'searching code': ['grep', 'search', 'ripgrep', 'codesearch'],
    'searching files': ['find', 'glob'],
    'listing files': ['list', 'ls', 'dir', 'list_files'],
    'delegating work': ['task', 'subagent'],
    'fetching a URL': ['webfetch', 'fetch'],
    'searching the web': ['websearch', 'web_search', 'search_web'],
    'updating tasks': ['todowrite'],
    'reviewing tasks': ['todoread'],
    'loading a skill': ['skill'],
    'waiting for input': ['question'],
    'inspecting code': ['lsp'],
    'formatting the response': ['structuredoutput', 'structured_output'],
    'working in PiChamber': ['pichamber'],
    'switching to planning': ['plan_enter'],
    'switching to building': ['plan_exit'],
};
const TOOL_STATUS_PHRASES = new Map(Object.entries(TOOLS_BY_STATUS_PHRASE)
    .flatMap(([phrase, tools]) => tools.map((tool) => [tool, phrase] as const)));
const WORKING_PHRASES = [
    'working',
    'processing',
    'preparing',
    'warming up',
    'gears turning',
    'computing',
    'calculating',
    'analyzing',
    'wheels spinning',
    'calibrating',
    'synthesizing',
    'connecting dots',
    'inspecting logic',
    'weighing options',
];

const getToolStatusPhrase = (toolName: string): string => {
    const trimmed = toolName.trim().toLowerCase().replace(/:\d+$/, '');
    const name = trimmed.split('.').filter(Boolean).at(-1) ?? trimmed;
    return TOOL_STATUS_PHRASES.get(name) ?? `using ${name.replaceAll('_', ' ')}`;
};

const hashString = (value: string): number => {
    let hash = 0;
    for (let index = 0; index < value.length; index += 1) {
        hash = ((hash << 5) - hash + value.charCodeAt(index)) | 0;
    }
    return Math.abs(hash);
};

const named = (statusText: string): ActivityStatus => ({ statusText, isGenericStatus: false });

export const getPiAssistantActivityStatus = (
    parts: Pick<ReadonlyMap<string, PiReducerMessagePart>, 'get'>,
    partOrder: readonly string[],
    genericKey: string,
): ActivityStatus => {
    for (let index = partOrder.length - 1; index >= 0; index -= 1) {
        const part = parts.get(partOrder[index]!);
        if (part?.type === 'tool' && (part.tool?.state === 'running' || part.tool?.state === 'pending')) {
            return named(getToolStatusPhrase(part.tool.name));
        }
        if (part?.type === 'thinking' && part.streaming) return named('thinking');
        if (part?.type === 'text' && part.streaming && part.text.trim()) return named('writing response');
    }
    // The same turn keeps the same phrase.
    return { statusText: WORKING_PHRASES[hashString(genericKey) % WORKING_PHRASES.length]!, isGenericStatus: true };
};

export const getActiveAssistantContext = (
    messages: Message[],
): { assistantId: string | null; model: ActiveAssistantModel | null } => {
    const newestFirst = [...messages].reverse();
    const assistant = newestFirst.find((message) => message.role === 'assistant') as
        (Message & { parentID?: string }) | undefined;
    const parent = assistant && messages.find((message) => message.role === 'user' && message.id === assistant.parentID) as
        (Message & { model?: { providerID?: string; modelID?: string } }) | undefined;
    const providerId = parent?.model?.providerID?.trim();
    const modelId = parent?.model?.modelID?.trim();
    return {
        assistantId: assistant?.id ?? null,
        model: providerId && modelId ? { providerId, modelId } : null,
    };
};

export function useAssistantStatus(): AssistantStatusSnapshot {
    const currentSessionId = useSessionUIStore((state) => state.currentSessionId);
    const currentSessionDirectory = useSessionUIStore((state) => state.currentSessionDirectory) ?? undefined;
    const messages = useSessionMessages(currentSessionId ?? '', currentSessionDirectory);
    const { assistantId: lastAssistantId, model: activeModel } = React.useMemo(
        () => getActiveAssistantContext(messages),
        [messages],
    );

    const activity = usePiSessionSnapshot(
        React.useCallback((state) => {
            const session = currentSessionId ? state.reducer.bySession.get(currentSessionId) : undefined;
            // Transcript records intentionally freeze their live tail. Always
            // prefer the reducer's authoritative streaming assistant so a new
            // thinking/tool part does not wait for that frozen record to publish.
            const assistantId = selectStreamingAssistantMessageId(session) ?? lastAssistantId;
            const partOrder = assistantId ? session?.partOrder.get(assistantId) : undefined;
            return getPiAssistantActivityStatus(
                session?.parts ?? EMPTY_PI_PARTS,
                partOrder ?? [],
                `${currentSessionId ?? ''}:${lastAssistantId ?? ''}`,
            );
        }, [currentSessionId, lastAssistantId]),
        (a, b) => a.statusText === b.statusText && a.isGenericStatus === b.isGenericStatus,
        currentSessionId ? `session:${currentSessionId}` : 'chrome',
    );
    const wasAborted = useSessionUIStore((state) => {
        const record = currentSessionId ? state.sessionAbortFlags.get(currentSessionId) : undefined;
        return record !== undefined && !record.acknowledged;
    });
    const { phase } = useCurrentSessionActivity();
    const status = useSessionStatus(currentSessionId ?? '', currentSessionDirectory) as
        { attempt?: number; next?: number } | undefined;

    const isWorking = !wasAborted && phase !== 'idle';
    const isRetry = isWorking && phase === 'retry';
    const attempt = isRetry ? status?.attempt : undefined;
    const next = isRetry ? status?.next : undefined;
    const retryInfo = React.useMemo(() => (isRetry ? { attempt, next } : null), [isRetry, attempt, next]);

    return {
        activeModel,
        working: {
            isWorking,
            statusText: isWorking ? activity.statusText : null,
            isGenericStatus: !isWorking || activity.isGenericStatus,
            retryInfo,
        },
    };
}
