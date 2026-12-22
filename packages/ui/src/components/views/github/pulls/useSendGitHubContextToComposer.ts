import React from 'react';
import { useRuntimeAPIs } from '@/hooks/useRuntimeAPIs';
import { attachContext, useInputStore } from '@/sync/input-store';
import { toast } from '@/components/ui';
import type { GitHubContextType } from '@/lib/api/types';
import { buildAgentContextPayloadText, buildAgentContextVisibleText, type AgentContextKind } from './pullLogic';
import { errorMessage } from '@/lib/errorMessage';

/**
 * Every "Send to agent" on a pull request: adds a line to the composer and
 * attaches the quoted context from the server's `context` route. The user
 * reviews both and sends them.
 */
export const useSendGitHubContextToComposer = () => {
  const apis = useRuntimeAPIs();
  const [sendingKey, setSendingKey] = React.useState<string | null>(null);

  const send = React.useCallback(
    async (input: {
      key: string;
      kind: AgentContextKind;
      directory: string;
      repo: string;
      number: number;
      contextType: GitHubContextType;
      contextOptions?: { ref?: string; includeDiff?: boolean };
      detail?: string;
    }): Promise<boolean> => {
      const github = apis.github;
      if (!github) {
        toast.error('GitHub is not available in this runtime');
        return false;
      }
      setSendingKey(input.key);
      try {
        const result = await github.agentContext(input.directory, input.repo, input.contextType, input.number, input.contextOptions);
        const visibleText = buildAgentContextVisibleText({
          kind: input.kind,
          repo: input.repo,
          number: input.number,
          detail: input.detail,
        });
        const payloadText = buildAgentContextPayloadText({
          kind: input.kind,
          repo: input.repo,
          number: input.number,
          contextText: result.text,
        });
        useInputStore.getState().setPendingInputText(visibleText, 'append');
        attachContext(`pr-${input.number}-${input.kind}.md`, payloadText);
        toast.success('Added to composer');
        return true;
      } catch (error) {
        toast.error(errorMessage(error, 'Failed to fetch GitHub context'));
        return false;
      } finally {
        setSendingKey(null);
      }
    },
    [apis.github],
  );

  return { send, sendingKey };
};
