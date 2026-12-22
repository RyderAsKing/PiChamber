import React from 'react';

import { useMobileAppActions } from '@/apps/mobileAppContext';
import { Icon } from '@/components/icon/Icon';
import { useEffectiveDirectory } from '@/hooks/useEffectiveDirectory';
import { describeTool, describeToolCall, getToolInput, getToolPath, getToolSkillName } from '@/lib/chat/tools';
import type { ToolPart } from '@/lib/chat/types';
import { openSkillSettings } from '@/lib/skills/openSkillSettings';
import { cn } from '@/lib/utils';
import { MinDurationShineText } from './MinDurationShineText';
import { openToolFile } from './openToolFile';
import { ToolDuration, ToolPath } from './ToolPartChrome';
import { TOOL_NORMAL_TITLE_STYLE, TOOL_ROW_DESCRIPTION_CLASS, TOOL_ROW_TITLE_CLASS } from './toolPartStyles';

/** A `read` call: its file opens in the Files panel, or its skill in Settings, so the row holds no body. */
export const ReadToolRow: React.FC<{ part: ToolPart; animate: boolean }> = ({ part, animate }) => {
    const mobileActions = useMobileAppActions();
    const directory = useEffectiveDirectory() ?? '';
    const skill = getToolSkillName(part);
    const { path } = describeToolCall(part, directory);
    const { offset } = getToolInput(part);
    const line = typeof offset === 'number' && offset > 0 ? Math.floor(offset) : undefined;
    const look = skill ? { title: 'Skill', icon: 'book' as const } : describeTool('read');

    return (
        <div
            // On touch, mobile.css gives this class the height of the rows that open.
            className="oc-static-tool-row flex w-full min-w-0 items-center gap-1.5 rounded-md py-1 pl-px pr-2"
            data-chat-activity-row="true"
        >
            <span className="inline-flex h-5 flex-shrink-0 items-center" style={{ color: 'var(--tools-icon)' }}>
                <Icon name={look.icon} className="h-3.5 w-3.5" />
            </span>
            <MinDurationShineText
                active={part.state?.status === 'running'}
                minDurationMs={1000}
                className={cn(TOOL_ROW_TITLE_CLASS, 'flex-shrink-0')}
                style={TOOL_NORMAL_TITLE_STYLE}
            >
                {look.title}
            </MinDurationShineText>
            {skill || path ? (
                <button
                    type="button"
                    onClick={() => {
                        if (skill) openSkillSettings(skill, mobileActions);
                        else void openToolFile(directory, getToolPath(part), line, mobileActions);
                    }}
                    className={cn('inline-flex !min-h-0 min-w-0 flex-1 items-center text-left text-[var(--tools-description)] hover:opacity-90', TOOL_ROW_DESCRIPTION_CLASS)}
                    title={skill ? `Open ${skill} in Settings` : line ? `${path}:${line}` : path}
                    aria-label={skill ? `Open ${skill} skill in Settings` : undefined}
                >
                    {skill ? <span className="truncate">{skill}</span> : <ToolPath path={path!} animate={animate} />}
                </button>
            ) : null}
            <ToolDuration part={part} />
        </div>
    );
};
