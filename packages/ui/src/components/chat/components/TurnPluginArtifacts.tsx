import React from 'react';

import { ExtensionToolView } from '@/components/extensions/ExtensionToolView';
import { useEffectiveDirectory } from '@/hooks/useEffectiveDirectory';
import type { PiExtensionDialogPayload } from '@/lib/pi/protocol';
import { markQuestionDrawn, sameToolQuestions, selectToolQuestions, toPluginQuestion } from '@/plugins/questions';
import type { PluginQuestion } from '@/plugins/types';
import { usePiSessionSnapshot } from '@/sync/pi-session-context';
import type { ContentChangeReason } from '@/hooks/useChatAutoFollow';
import AssistantTextPart from '../message/parts/AssistantTextPart';
import type { StreamPhase } from '../message/types';
import type { TurnActivityRecord, TurnRecord } from '../lib/turns/types';
import type { TurnArtifact } from './useTurnArtifacts';

/** What the narrative strand draws, in the turn's order: the agent's text between tool calls, or a drawn tool call. */
type TurnStrandItem =
    | { kind: 'text'; activity: TurnActivityRecord }
    | { kind: 'artifact'; artifact: TurnArtifact };


const NO_QUESTIONS: PiExtensionDialogPayload[] = [];

/**
 * The questions this session's tool calls wait on, keyed by tool call id.
 * Read from the live session's pending dialogs on the `dialogs` topic, so
 * streaming text and tool updates do not re-render the artifacts.
 */
function useToolQuestions(sessionId: string | undefined): Map<string, PluginQuestion> {
    const dialogs = usePiSessionSnapshot(
        (state) => {
            const pending = sessionId ? state.reducer.bySession.get(sessionId)?.extensionDialogs : undefined;
            if (!pending || pending.length === 0) return NO_QUESTIONS;
            const questions = selectToolQuestions(pending);
            return questions.length === 0 ? NO_QUESTIONS : questions;
        },
        sameToolQuestions,
        'dialogs',
        sessionId ?? '',
    );
    return React.useMemo(() => {
        const byCall = new Map<string, PluginQuestion>();
        if (!sessionId) return byCall;
        for (const dialog of dialogs) {
            // The first question of a call is the one the dock shows too.
            if (dialog.toolCallId && !byCall.has(dialog.toolCallId)) {
                byCall.set(dialog.toolCallId, toPluginQuestion(sessionId, dialog));
            }
        }
        return byCall;
    }, [dialogs, sessionId]);
}

/** One artifact. While it is handed a question, the dock knows it is drawn here. */
function ArtifactItem({ artifact, directory, question, sessionId }: {
    artifact: TurnArtifact;
    directory: string | null;
    question: PluginQuestion | undefined;
    sessionId: string | undefined;
}) {
    const { part, Component } = artifact;
    const requestId = Component ? question?.requestId : undefined;
    React.useEffect(() => (requestId ? markQuestionDrawn(requestId) : undefined), [requestId]);
    if (!Component) return <ExtensionToolView part={part} sessionId={sessionId} directory={directory} />;
    return (
        <React.Suspense fallback={null}>
            <Component part={part} directory={directory} question={question} />
        </React.Suspense>
    );
}

interface StrandStreamProps {
    isLiveTurn: boolean;
    activeStreamingMessageId?: string | null;
    activeStreamingPhase?: StreamPhase | null;
    onContentChange?: (reason?: ContentChangeReason) => void;
}

/** Only mounted for a turn that has artifacts, so other turns skip the lookups. */
function ArtifactList({ items, sessionId, isLiveTurn, activeStreamingMessageId, activeStreamingPhase, onContentChange }: {
    items: TurnStrandItem[];
    sessionId: string | undefined;
} & StrandStreamProps) {
    const directory = useEffectiveDirectory() ?? null;
    const questions = useToolQuestions(sessionId);
    return (
        <div className="chat-message-column" data-turn-artifacts="true">
            {items.map((item) => {
                if (item.kind === 'text') {
                    const { activity } = item;
                    const streaming = isLiveTurn && activeStreamingMessageId && activity.messageId === activeStreamingMessageId;
                    return (
                        <AssistantTextPart
                            key={activity.id}
                            part={activity.part}
                            messageId={activity.messageId}
                            streamPhase={streaming ? activeStreamingPhase ?? 'streaming' : 'completed'}
                            onContentChange={onContentChange}
                        />
                    );
                }
                const { artifact } = item;
                return (
                    <ArtifactItem
                        key={artifact.id}
                        artifact={artifact}
                        directory={directory}
                        sessionId={sessionId}
                        question={artifact.part.callID ? questions.get(artifact.part.callID) : undefined}
                    />
                );
            })}
        </div>
    );
}

/**
 * The `turn.artifacts` plugin slot: tool calls a native plugin draws (a
 * Visuals page, for example), and tool views extensions ask for with
 * `details.pichamber.view`, between the activity rail and the reply
 * (`useTurnArtifacts` finds them). A view wins over a native plugin's
 * component, so a user's own extension can take over a tool a bundled plugin
 * also draws. They stay in view when the rail collapses, and the agent's
 * text between tool calls comes with them, in the turn's order, so each
 * artifact keeps the words that introduce it; the rail then lists only the
 * calls. A native plugin draws only the calls
 * it made (`plugins/ownership.ts`): a plugin that is off draws nothing new,
 * and another extension's tool of the same name is not drawn as its own.
 * A call that waits on a question gets
 * it as `question`, and its component must offer every choice: the dock
 * above the composer folds to one line while the question is drawn here.
 */
const TurnPluginArtifacts: React.FC<{ turn: TurnRecord; artifacts: TurnArtifact[] } & StrandStreamProps> = ({ turn, artifacts, ...stream }) => {
    const items = React.useMemo((): TurnStrandItem[] => {
        const byId = new Map(artifacts.map((artifact) => [artifact.id, artifact]));
        return turn.activityParts.flatMap((activity): TurnStrandItem[] => {
            if (activity.kind === 'justification') return [{ kind: 'text', activity }];
            const artifact = byId.get(activity.id);
            return artifact ? [{ kind: 'artifact', artifact }] : [];
        });
    }, [artifacts, turn.activityParts]);

    if (artifacts.length === 0) return null;
    return <ArtifactList items={items} sessionId={turn.userMessage.info.sessionID} {...stream} />;
};

export default React.memo(TurnPluginArtifacts);
