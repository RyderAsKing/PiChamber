import React from 'react';

import { useEffectiveDirectory } from '@/hooks/useEffectiveDirectory';
import type { ToolPart } from '@/lib/chat/types';
import { hasExtensionToolView } from '@/lib/pi/extension-blocks';
import { getTurnArtifact, isNativeArtifactTool } from '@/plugins/registry';
import { selectOnPluginUis, usePluginsStore } from '@/plugins/store';
import type { TurnRecord } from '../lib/turns/types';

export interface TurnArtifact {
    id: string;
    part: ToolPart;
    /** A native plugin's component, or null for an extension's tool view. */
    Component: ReturnType<typeof getTurnArtifact>;
}

const NO_ARTIFACTS: TurnArtifact[] = [];

/**
 * The turn's tool calls that draw something in the chat: a native plugin's
 * artifact (a Visuals page) or an extension's tool view
 * (`details.pichamber.view`). A view wins over a native plugin's component.
 */
export function useTurnArtifacts(turn: TurnRecord): TurnArtifact[] {
    const directory = useEffectiveDirectory() ?? null;
    // Asked only for a running call with no details yet.
    const onKey = usePluginsStore(selectOnPluginUis(directory));
    const hasTools = turn.hasTools;
    return React.useMemo(() => {
        if (!hasTools) return NO_ARTIFACTS;
        const on = new Set(onKey ? onKey.split('\n') : []);
        const isPluginOn = (uiId: string) => on.has(uiId);
        const found = turn.activityParts.flatMap((activity): TurnArtifact[] => {
            if (activity.kind !== 'tool' || activity.part.type !== 'tool') return [];
            const part = activity.part as ToolPart;
            if (hasExtensionToolView(part.state?.metadata)) return [{ id: activity.id, part, Component: null }];
            if (!isNativeArtifactTool(part.tool)) return [];
            const status = part.state?.status;
            const Component = getTurnArtifact(part.tool, part.state?.metadata, {
                working: status === 'pending' || status === 'running',
                isPluginOn,
            });
            return Component ? [{ id: activity.id, part, Component }] : [];
        });
        return found.length > 0 ? found : NO_ARTIFACTS;
    }, [hasTools, onKey, turn.activityParts]);
}
