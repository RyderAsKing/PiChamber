import React from 'react';
import type { Message } from '@/lib/chat/types';
import type { PiReducerMessagePart } from '@/lib/pi/event-reducer';
import { getProviderModelDisplayName } from '@/lib/modelDisplay';
import { useConfigStore } from '@/stores/useConfigStore';
import { useSessionUIStore } from '@/sync/session-ui-store';
import { useSessionMessages, useSessionStatus } from '@/sync/sync-context';
import { usePiSessionSnapshot } from '@/sync/pi-session-context';
import { selectStreamingAssistantMessageId } from '@/sync/suspend-live-tail-records';
import { useCurrentSessionActivity } from './useSessionActivity';

/** What Pi is doing in the open session, for the live status line. */
export interface AssistantStatus {
    activeModel: ActiveAssistantModel | null;
    isWorking: boolean;
    statusText: string | null;
    isGenericStatus: boolean;
    retryInfo: { attempt?: number; next?: number } | null;
}

interface ActiveAssistantModel {
    providerId: string;
    modelId: string;
}

interface ActiveAssistantContext {
    assistantId: string | null;
    model: ActiveAssistantModel | null;
}

const EMPTY_PI_PARTS = new Map<string, PiReducerMessagePart>();
const TOOL_STATUS_PHRASES: Record<string, string> = {
    read: 'reading files',
    view: 'reading files',
    file_read: 'reading files',
    cat: 'reading files',
    write: 'editing files',
    create: 'editing files',
    file_write: 'editing files',
    edit: 'editing files',
    multiedit: 'editing files',
    apply_patch: 'editing files',
    str_replace: 'editing files',
    str_replace_based_edit_tool: 'editing files',
    bash: 'executing commands',
    shell: 'executing commands',
    cmd: 'executing commands',
    terminal: 'executing commands',
    grep: 'searching code',
    search: 'searching code',
    find: 'searching files',
    ripgrep: 'searching code',
    glob: 'searching files',
    list: 'listing files',
    ls: 'listing files',
    dir: 'listing files',
    list_files: 'listing files',
    task: 'delegating work',
    subagent: 'delegating work',
    webfetch: 'fetching a URL',
    fetch: 'fetching a URL',
    websearch: 'searching the web',
    web_search: 'searching the web',
    search_web: 'searching the web',
    codesearch: 'searching code',
    todowrite: 'updating tasks',
    todoread: 'reviewing tasks',
    skill: 'loading a skill',
    question: 'waiting for input',
    lsp: 'inspecting code',
    structuredoutput: 'formatting the response',
    structured_output: 'formatting the response',
    pichamber: 'working in PiChamber',
    plan_enter: 'switching to planning',
    plan_exit: 'switching to building',
};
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

type ParsedStatusResult = {
    statusText: string;
    isGenericStatus: boolean;
};

const sameStatus = (a: ParsedStatusResult, b: ParsedStatusResult): boolean =>
    a.statusText === b.statusText && a.isGenericStatus === b.isGenericStatus;

const normalizeStatusToolName = (toolName: string): string => {
    const trimmed = toolName.trim().toLowerCase().replace(/:\d+$/, '');
    if (!trimmed.includes('.')) return trimmed;
    const segments = trimmed.split('.').filter(Boolean);
    return segments[segments.length - 1] ?? trimmed;
};

const getToolStatusPhrase = (toolName: string): string => {
    const normalized = normalizeStatusToolName(toolName);
    return TOOL_STATUS_PHRASES[normalized] ?? `using ${normalized.replaceAll('_', ' ')}`;
};

const hashString = (value: string): number => {
    let hash = 0;
    for (let index = 0; index < value.length; index += 1) {
        hash = ((hash << 5) - hash + value.charCodeAt(index)) | 0;
    }
    return Math.abs(hash);
};

const getStableWorkingPhrase = (key: string): string => {
    return WORKING_PHRASES[hashString(key) % WORKING_PHRASES.length] ?? 'working';
};

export const getPiAssistantActivityStatus = (
    parts: Pick<ReadonlyMap<string, PiReducerMessagePart>, 'get'>,
    partOrder: readonly string[],
    genericKey: string,
): ParsedStatusResult => {
    for (let index = partOrder.length - 1; index >= 0; index -= 1) {
        const partId = partOrder[index];
        const part = partId ? parts.get(partId) : undefined;
        if (!part) continue;

        if (part.type === 'tool' && (part.tool?.state === 'running' || part.tool?.state === 'pending')) {
            return {
                statusText: getToolStatusPhrase(part.tool.name),
                isGenericStatus: false,
            };
        }

        if (part.type === 'thinking' && part.streaming) {
            return {
                statusText: 'thinking',
                isGenericStatus: false,
            };
        }

        if (part.type === 'text' && part.streaming && part.text.trim().length > 0) {
            return {
                statusText: 'writing response',
                isGenericStatus: false,
            };
        }
    }

    return {
        statusText: getStableWorkingPhrase(genericKey),
        isGenericStatus: true,
    };
};

export const getActiveAssistantContext = (messages: Message[]): ActiveAssistantContext => {
    let assistantId: string | null = null;
    let parentId: string | null = null;

    for (let index = messages.length - 1; index >= 0; index -= 1) {
        const message = messages[index];
        if (message?.role !== 'assistant') continue;

        const candidate = message as Message & { parentID?: unknown };
        assistantId = message.id;
        parentId = typeof candidate.parentID === 'string' && candidate.parentID.trim().length > 0
            ? candidate.parentID
            : null;
        break;
    }

    if (!assistantId || !parentId) {
        return { assistantId, model: null };
    }

    for (let index = messages.length - 1; index >= 0; index -= 1) {
        const message = messages[index];
        if (message?.role !== 'user' || message.id !== parentId) continue;

        const candidate = message as Message & {
            model?: { providerID?: unknown; modelID?: unknown };
        };
        const providerId = typeof candidate.model?.providerID === 'string'
            ? candidate.model.providerID.trim()
            : '';
        const modelId = typeof candidate.model?.modelID === 'string'
            ? candidate.model.modelID.trim()
            : '';

        return {
            assistantId,
            model: providerId && modelId ? { providerId, modelId } : null,
        };
    }

    return { assistantId, model: null };
};

export function useAssistantStatus(): AssistantStatus {
    const currentSessionId = useSessionUIStore((state) => state.currentSessionId);
    const directory = useSessionUIStore((state) => state.currentSessionDirectory) ?? undefined;
    const messages = useSessionMessages(currentSessionId ?? '', directory);
    const activeAssistant = React.useMemo(() => getActiveAssistantContext(messages), [messages]);
    const lastAssistantId = activeAssistant.assistantId;

    const { statusText, isGenericStatus } = usePiSessionSnapshot(
        React.useCallback((state) => {
            const session = currentSessionId
                ? state.reducer.bySession.get(currentSessionId)
                : undefined;
            // Transcript records intentionally freeze their live tail. Always
            // prefer the reducer's authoritative streaming assistant so a new
            // thinking/tool part does not wait for that frozen record to publish.
            const statusAssistantId = selectStreamingAssistantMessageId(session) ?? lastAssistantId;
            return getPiAssistantActivityStatus(
                session?.parts ?? EMPTY_PI_PARTS,
                (statusAssistantId ? session?.partOrder.get(statusAssistantId) : undefined) ?? [],
                `${currentSessionId ?? ''}:${lastAssistantId ?? ''}`,
            );
        }, [currentSessionId, lastAssistantId]),
        sameStatus,
        currentSessionId ? `session:${currentSessionId}` : 'chrome',
    );
    const { isWorking } = useCurrentSessionActivity();
    const status = useSessionStatus(currentSessionId ?? '', directory);
    const retry = status?.type === 'retry' ? status as { attempt?: number; next?: number } : null;
    const attempt = retry?.attempt;
    const next = retry?.next;
    const isRetrying = isWorking && retry !== null;

    return React.useMemo(() => ({
        activeModel: activeAssistant.model,
        isWorking,
        statusText: isWorking ? statusText : null,
        isGenericStatus: !isWorking || isGenericStatus,
        retryInfo: isRetrying ? { attempt, next } : null,
    }), [activeAssistant.model, isWorking, statusText, isGenericStatus, isRetrying, attempt, next]);
}

export const useAssistantModelName = (model: ActiveAssistantModel | null): string | null =>
    useConfigStore((state) => model
        ? getProviderModelDisplayName(state.providers.find((provider) => provider.id === model.providerId), model.modelId) || null
        : null);
