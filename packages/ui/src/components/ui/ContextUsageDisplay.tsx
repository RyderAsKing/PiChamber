import React from 'react';
import { ContextProgressIcon } from '@/components/ui/ContextProgressIcon';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';

const formatTokens = (tokens: number) => {
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`;
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1)}K`;
  return tokens.toFixed(1).replace(/\.0$/, '');
};

/** How full the model's context is, with the token counts on hover. */
export const ContextUsageDisplay: React.FC<{
  totalTokens: number;
  percentage: number;
  contextLimit: number;
  outputLimit: number;
}> = ({ totalTokens, percentage, contextLimit, outputLimit }) => {
  const percent = `${Math.min(percentage, 999).toFixed(1)}%`;
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <div
          className="app-region-no-drag flex h-9 shrink-0 select-none items-center gap-1.5 px-1 typography-ui-label font-semibold leading-none text-foreground"
          aria-label="Context usage"
        >
          <ContextProgressIcon percentage={percentage} size={20} className="h-4.5 w-4.5 -rotate-90" />
          {percent}
        </div>
      </TooltipTrigger>
      <TooltipContent>
        <div className="space-y-0.5">
          {[
            `Used tokens: ${formatTokens(totalTokens)}`,
            `Context limit: ${formatTokens(contextLimit)}`,
            `Output limit: ${formatTokens(Math.max(outputLimit, 0))}`,
            `${percent} used`,
          ].map((line) => <p key={line} className="typography-micro leading-tight">{line}</p>)}
        </div>
      </TooltipContent>
    </Tooltip>
  );
};
