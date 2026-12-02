import React from 'react';

import { nativeRailId, parseRailPanelId, type NativeRailPanel } from '@/lib/surfaces/panels';
import type { PiReducerSessionState } from '@/lib/pi/reducers/reducerTypes';
import { pluginMadeCall } from './ownership';
import { isLegacySubagentDetails } from './subagents/details';
import { sessionHasSubagentCall } from './subagents/sessionCalls';
import { isLegacyVisualsResult } from './visuals/ownership';
import type { NativePluginPanel, NativePluginUi, TurnArtifactProps } from './types';

/**
 * Native plugin UI halves. Components load on first use so plugins add
 * nothing to the startup bundle.
 */
const NATIVE_PLUGIN_UIS: readonly NativePluginUi[] = [
  {
    id: 'visuals',
    features: [
      'Draws each page in the chat, between the agent\'s steps and its reply',
      'Page and code views, with copy, download, and full-window view',
      'Shows variants at full width, one at a time, when the agent asks you to pick one, with a note for your choice',
    ],
    turnArtifacts: {
      render_html: React.lazy(() => import('./visuals/VisualsArtifact')),
      render_choices: React.lazy(() => import('./visuals/ChoicesArtifact')),
    },
    isLegacyResult: isLegacyVisualsResult,
  },
  {
    id: 'subagents',
    features: [
      'Shows each sub-agent in the chat as a card with its model and progress',
      'Opens any sub-agent on its own in the Agents panel, with its steps and answer',
    ],
    turnArtifacts: {
      subagent: React.lazy(() => import('./subagents/SubagentsArtifact')),
    },
    isLegacyResult: (toolName, metadata) => toolName === 'subagent' && isLegacySubagentDetails(metadata),
    panels: [
      {
        id: 'agents',
        title: 'Agents',
        icon: 'robot-2',
        description: 'Sub-agent runs in this session',
        hasContent: sessionHasSubagentCall,
        component: React.lazy(() => import('./subagents/AgentsSurface').then((module) => ({ default: module.AgentsSurface }))),
      },
    ],
  },
];

const turnArtifactsByTool = new Map<string, { ui: NativePluginUi; component: React.ComponentType<TurnArtifactProps> }>();
for (const ui of NATIVE_PLUGIN_UIS) {
  for (const [toolName, component] of Object.entries(ui.turnArtifacts ?? {})) {
    if (!turnArtifactsByTool.has(toolName)) turnArtifactsByTool.set(toolName, { ui, component });
  }
}

/** The tool names native plugins draw, so a slot can skip other calls cheaply. */
export const isNativeArtifactTool = (toolName: string | undefined): boolean => (
  toolName ? turnArtifactsByTool.has(toolName) : false
);

/**
 * The `turn.artifacts` component for a tool call, if a native plugin made it
 * (`ownership.ts`). `isPluginOn` is asked only for a running call with no
 * details yet.
 */
export const getTurnArtifact = (
  toolName: string | undefined,
  metadata: unknown,
  call: { working: boolean; isPluginOn: (uiId: string) => boolean },
): React.ComponentType<TurnArtifactProps> | null => {
  const entry = toolName ? turnArtifactsByTool.get(toolName) : undefined;
  if (!entry || !toolName) return null;
  const { ui, component } = entry;
  const made = pluginMadeCall({
    pluginId: ui.id,
    metadata,
    isLegacyResult: ui.isLegacyResult ? (value) => ui.isLegacyResult!(toolName, value) : undefined,
    working: call.working ? { pluginOn: call.isPluginOn(ui.id) } : undefined,
  });
  return made ? component : null;
};

/** What a native plugin shows in PiChamber, for its Settings page. */
export const getNativePluginFeatures = (uiId: string | undefined): string[] => (
  NATIVE_PLUGIN_UIS.find((ui) => ui.id === uiId)?.features ?? []
);

/** A native plugin's panel by rail id (`plugin:<pluginId>/<panelId>`). */
export const getNativePluginPanel = (railId: string | null | undefined): NativePluginPanel | null => {
  const ref = parseRailPanelId(railId);
  if (ref?.kind !== 'native') return null;
  const ui = NATIVE_PLUGIN_UIS.find((entry) => entry.id === ref.pluginId);
  return ui?.panels?.find((panel) => panel.id === ref.panelId) ?? null;
};

/** Every native plugin panel, with whether the session has content for it. */
export const getNativeRailPanels = (session: PiReducerSessionState | undefined): NativeRailPanel[] => (
  NATIVE_PLUGIN_UIS.flatMap((ui) => (ui.panels ?? []).map((panel) => ({
    railId: nativeRailId(ui.id, panel.id),
    label: panel.title,
    icon: panel.icon,
    description: panel.description,
    available: panel.hasContent(session),
  })))
);
