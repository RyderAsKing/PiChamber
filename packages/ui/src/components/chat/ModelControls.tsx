import React from 'react';
import { Icon } from '@/components/icon/Icon';
import { ModelDetails } from '@/components/model-picker/ModelDetails';
import { ModelPickerList } from '@/components/model-picker/ModelPickerList';
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { MobileOverlayPanel } from '@/components/ui/MobileOverlayPanel';
import { ProviderLogo } from '@/components/ui/ProviderLogo';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { WorkingMark } from '@/components/ui/WorkingMark';
import { useIsTextTruncated } from '@/hooks/useIsTextTruncated';
import { usePiReadiness } from '@/hooks/usePiReadiness';
import { useTabletLayout } from '@/lib/device';
import { getProviderModelDisplayName } from '@/lib/modelDisplay';
import { cycleThinkingLevel, thinkingLevelLabel } from '@/lib/pi/thinking';
import { cn } from '@/lib/utils';
import { ADD_PROVIDER_SENTINEL } from '@/stores/config/selection';
import { useConfigStore } from '@/stores/useConfigStore';
import { useUIStore } from '@/stores/useUIStore';
import { focusChatInput } from './composer/editor/dom';
import { MobileModelPicker } from './controls/MobileModelPicker';
import { useComposerModel, type ComposerModel } from './controls/useComposerModel';
import { usePickedLevels } from './controls/usePickedLevels';
import { ThinkingLevelControl, ThinkingLevelPicker } from './ThinkingLevelControl';

/** The sheet a phone shows for the composer. */
export type MobileControlsPanel = 'model' | 'variant' | null;

const PHONE_LABEL_LENGTH = 16;

const closePicker = () => useUIStore.getState().setModelSelectorOpen(false);

const openAddProvider = () => {
  closePicker();
  useConfigStore.getState().setSelectedProvider(ADD_PROVIDER_SENTINEL);
  const ui = useUIStore.getState();
  ui.setSettingsPage('providers');
  ui.setSettingsDialogOpen(true);
};

const DesktopModelPicker: React.FC<{ composer: ComposerModel }> = ({ composer }) => {
  const levels = usePickedLevels(composer);
  return (
    <>
      <div className="border-b border-border/40 p-1">
        <button
          type="button"
          onClick={openAddProvider}
          className="typography-meta flex w-full cursor-pointer items-center gap-1 rounded-md px-2 py-1.5 font-medium text-foreground hover:bg-interactive-hover/50"
        >
          <Icon name="add" className="size-4 text-muted-foreground" />
          Add new provider
        </button>
      </div>
      <ModelPickerList
        selectedModel={{ providerID: composer.providerId, modelID: composer.modelId }}
        onSelect={(entry) => {
          levels.pick(entry);
          closePicker();
        }}
        onEscape={closePicker}
        onSideKey={(entry, direction) => {
          const options = composer.levelsOf(entry.providerID, entry.modelID);
          if (options.length === 0) return false;
          levels.setLevel(entry, cycleThinkingLevel(options, levels.levelOf(entry), direction));
          return true;
        }}
        renderRowEnd={(entry, { isHighlighted, isSelected }) => (
          (isHighlighted || isSelected) && composer.levelsOf(entry.providerID, entry.modelID).length > 0 ? (
            <span className={cn('typography-micro whitespace-nowrap', levels.isPicked(entry) ? 'text-foreground' : 'text-muted-foreground')}>
              Thinking: {thinkingLevelLabel(levels.levelOf(entry))}
            </span>
          ) : null
        )}
      />
    </>
  );
};

interface ModelControlsProps {
  className?: string;
  /** Keep model/variant names visible even when the control is in a narrow flex slot. */
  keepLabels?: boolean;
  mobilePanel?: MobileControlsPanel;
  onMobilePanelChange?: (panel: MobileControlsPanel) => void;
}

/** The composer's model and thinking level: dropdowns, or sheets on phones. */
export const ModelControls: React.FC<ModelControlsProps> = ({ className, keepLabels = false, mobilePanel = null, onMobilePanelChange }) => {
  const composer = useComposerModel();
  const { providerId, modelId, thinking, levels } = composer;
  const { isReady, isUnavailable } = usePiReadiness();
  const { enabled: isTabletLayout } = useTabletLayout();
  const isPhone = useUIStore((state) => state.isMobile) && !isTabletLayout;
  const pickerOpen = useUIStore((state) => state.isModelSelectorOpen);
  const provider = useConfigStore((state) => state.providers).find((entry) => entry.id === providerId);
  useConfigStore((state) => state.modelsMetadata);
  const metadata = modelId ? useConfigStore.getState().getModelMetadata(providerId, modelId) : undefined;
  const showPanel = (panel: MobileControlsPanel) => onMobilePanelChange?.(panel);
  const closePanel = () => showPanel(null);

  // Closed from here, by a pick, or by its shortcut: typing goes on.
  React.useEffect(() => {
    if (!pickerOpen) return;
    return () => { requestAnimationFrame(focusChatInput); };
  }, [pickerOpen]);

  const name = getProviderModelDisplayName(provider, modelId, { fallbackLabel: 'Select model', maxLength: 40 });
  const cutName = isPhone && name.length > PHONE_LABEL_LENGTH ? `${name.slice(0, PHONE_LABEL_LENGTH)}...` : name;
  const label = isReady ? cutName : isUnavailable ? 'Unavailable' : 'Loading...';
  const labelRef = React.useRef<HTMLSpanElement>(null);
  const isLabelTruncated = useIsTextTruncated(labelRef, [label, isPhone]);

  const trigger = (
    <button
      type="button"
      onClick={isPhone ? () => showPanel('model') : undefined}
      disabled={!isReady}
      className={cn(
        'model-controls__model-trigger flex min-w-0 items-center gap-1.5',
        isPhone ? 'h-9 focus:outline-none' : 'h-7',
        isReady ? 'cursor-pointer text-foreground hover:opacity-70' : 'cursor-not-allowed text-muted-foreground',
      )}
    >
      {isReady && providerId ? <ProviderLogo providerId={providerId} className="size-3.5 shrink-0" />
        : isReady || isUnavailable ? <Icon name="pencil-ai" className="size-3.5 shrink-0 text-muted-foreground" />
        : <WorkingMark className="size-3.5 shrink-0" />}
      <span
        ref={labelRef}
        className={cn(
          'model-controls__model-label typography-meta overflow-hidden whitespace-nowrap font-normal',
          !isPhone && 'min-w-0 max-w-[260px]',
          isPhone && !keepLabels && 'min-w-0 max-w-[120px]',
        )}
      >
        <span className={cn('marquee-text', isLabelTruncated && 'marquee-text--active')}>{label}</span>
      </span>
      {isReady ? <Icon name="arrow-down-s" className="size-3.5 shrink-0 text-muted-foreground" /> : null}
    </button>
  );

  return (
    <div
      className={cn(
        'flex items-center',
        isPhone ? 'gap-x-1' : 'gap-x-3',
        keepLabels ? 'w-max shrink-0' : 'min-w-0 @container/model-controls',
        // Only force full-width + truncation behaviors on true mobile layouts.
        isPhone && !keepLabels && 'w-full overflow-hidden',
        className,
      )}
    >
      <DropdownMenu open={isReady && !isPhone && pickerOpen} onOpenChange={(open) => useUIStore.getState().setModelSelectorOpen(open)}>
        <Tooltip delayDuration={600}>
          <TooltipTrigger asChild>
            {isPhone ? trigger : <DropdownMenuTrigger asChild disabled={!isReady}>{trigger}</DropdownMenuTrigger>}
          </TooltipTrigger>
          {modelId ? (
            <TooltipContent align="start" sideOffset={8}>
              <ModelDetails name={metadata?.name ?? name} providerName={provider?.name ?? providerId} metadata={metadata} />
            </TooltipContent>
          ) : null}
        </Tooltip>
        <DropdownMenuContent
          className="flex w-[min(380px,calc(100vw-2rem))] flex-col bg-[var(--surface-elevated)] p-0"
          align="end"
          alignOffset={-40}
        >
          <DesktopModelPicker composer={composer} />
        </DropdownMenuContent>
      </DropdownMenu>

      {isReady && levels.length > 0 ? (
        <ThinkingLevelControl
          levels={levels}
          value={thinking}
          onChange={composer.setThinking}
          keepLabel={keepLabels}
          onOpenSheet={isPhone ? () => showPanel('variant') : undefined}
        />
      ) : null}

      {isPhone && mobilePanel === 'model' ? (
        <MobileModelPicker
          composer={composer}
          onClose={closePanel}
          onPicked={() => {
            closePanel();
            requestAnimationFrame(focusChatInput);
          }}
        />
      ) : null}
      {isPhone && levels.length > 0 ? (
        <MobileOverlayPanel open={mobilePanel === 'variant'} onClose={closePanel} title="Thinking">
          <ThinkingLevelPicker levels={levels} value={thinking} onChange={composer.setThinking} />
        </MobileOverlayPanel>
      ) : null}
    </div>
  );
};
