import React from 'react';
import { Icon } from '@/components/icon/Icon';
import { ModelPickerList } from '@/components/model-picker/ModelPickerList';
import { ProviderLogo } from '@/components/ui/ProviderLogo';
import { dropdownTriggerVariants } from '@/components/ui/dropdown-trigger';
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { SETTINGS_SELECT_ROW_TRIGGER_CLASS } from '@/components/sections/shared/SettingsSection';
import { getModelDisplayName } from '@/lib/modelDisplay';
import { cn } from '@/lib/utils';
import { useConfigStore } from '@/stores/useConfigStore';

type SettingsModelPickerValue = { providerId: string; modelId: string };

type SettingsModelPickerProps = {
  value?: SettingsModelPickerValue | null;
  noneLabel: string;
  ariaLabel: string;
  className?: string;
  onChange: (model: SettingsModelPickerValue | null) => void;
};

/** Settings-sized trigger that opens the shared model picker. */
export const SettingsModelPicker: React.FC<SettingsModelPickerProps> = ({
  value,
  noneLabel,
  ariaLabel,
  className,
  onChange,
}) => {
  const providers = useConfigStore((state) => state.providers);
  const [open, setOpen] = React.useState(false);
  const selectedModel = providers.find((provider) => provider.id === value?.providerId)?.models.find((model) => model.id === value?.modelId);
  const selectedLabel = value ? getModelDisplayName(selectedModel, value.modelId) : noneLabel;

  return (
    <DropdownMenu modal={false} open={open} onOpenChange={setOpen}>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          aria-label={ariaLabel}
          className={cn(
            dropdownTriggerVariants({ size: 'default' }),
            SETTINGS_SELECT_ROW_TRIGGER_CLASS,
            'min-w-0',
            className,
          )}
        >
          <span className="flex min-w-0 flex-1 items-center gap-2">
            {value?.providerId ? (
              <ProviderLogo providerId={value.providerId} className="size-4 shrink-0" />
            ) : null}
            <span className={cn('truncate', value ? 'text-foreground' : 'text-muted-foreground')}>
              {selectedLabel}
            </span>
          </span>
          <Icon name="arrow-down-s" className="size-4 shrink-0" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="start"
        portalToBody
        positionerClassName="z-[80]"
        className="flex w-[min(380px,calc(100vw-2rem))] flex-col bg-[var(--surface-elevated)] p-0"
      >
        <ModelPickerList
          onSelect={(entry) => {
            onChange({ providerId: entry.providerID, modelId: entry.modelID });
            setOpen(false);
          }}
          noneLabel={noneLabel}
          selectedModel={value ? { providerID: value.providerId, modelID: value.modelId } : null}
          onSelectNone={() => {
            onChange(null);
            setOpen(false);
          }}
          onEscape={() => setOpen(false)}
        />
      </DropdownMenuContent>
    </DropdownMenu>
  );
};
