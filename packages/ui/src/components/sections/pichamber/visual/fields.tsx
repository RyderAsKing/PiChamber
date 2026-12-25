import React from 'react';

import { Icon } from '@/components/icon/Icon';
import {
  SETTINGS_ICON_BUTTON_CLASS,
  SETTINGS_NUMBER_STEPPER_ROW_CLASS,
  SETTINGS_NUMBER_UNIT_CLASS,
  SETTINGS_SELECT_SIZE,
  SETTINGS_SELECT_TRIGGER_CLASS,
  SettingsStackedField,
} from '@/components/sections/shared/SettingsSection';
import { Button } from '@/components/ui/button';
import { NumberInput } from '@/components/ui/number-input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';

interface Choice<T extends string> {
  id: T;
  label: string;
  /** CSS font list, for a choice that is a font. */
  stack?: string;
}

/** A dropdown over a fixed list of choices. */
export function ChoiceSelect<T extends string>({ value, choices, onChange, ariaLabel, className = SETTINGS_SELECT_TRIGGER_CLASS }: {
  value: T;
  choices: ReadonlyArray<Choice<T>>;
  onChange: (value: T) => void;
  ariaLabel: string;
  className?: string;
}) {
  return (
    <Select value={value} onValueChange={(next) => onChange(next as T)}>
      <SelectTrigger aria-label={ariaLabel} size={SETTINGS_SELECT_SIZE} className={className}>
        <SelectValue>{choices.find((choice) => choice.id === value)?.label}</SelectValue>
      </SelectTrigger>
      <SelectContent>
        {choices.map((choice) => (
          <SelectItem key={choice.id} value={choice.id}>
            {choice.stack ? <span style={{ fontFamily: choice.stack }}>{choice.label}</span> : choice.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

export const ResetButton: React.FC<{ of: string; onReset: () => void; disabled?: boolean }> = ({ of, onReset, disabled }) => (
  <Button
    size="sm"
    type="button"
    variant="ghost"
    onClick={onReset}
    disabled={disabled}
    className={SETTINGS_ICON_BUTTON_CLASS}
    aria-label={`Reset ${of}`}
    title={'Reset'}
  >
    <Icon name="restart" className="h-3.5 w-3.5" />
  </Button>
);

/** A labelled number with its unit and a way back to the default. */
export const NumberField: React.FC<{
  label: string;
  info?: string;
  settingsItem: string;
  value: number;
  defaultValue: number;
  onChange: (value: number) => void;
  unit: string;
  min: number;
  max: number;
  step: number;
}> = ({ label, info, settingsItem, value, defaultValue, onChange, unit, min, max, step }) => (
  <SettingsStackedField label={label} info={info} settingsItem={settingsItem} controlClassName="w-full">
    <div className={SETTINGS_NUMBER_STEPPER_ROW_CLASS}>
      <NumberInput value={value} onValueChange={onChange} min={min} max={max} step={step} aria-label={label} />
      <span className={SETTINGS_NUMBER_UNIT_CLASS}>{unit}</span>
      <ResetButton of={label.toLowerCase()} onReset={() => onChange(defaultValue)} disabled={value === defaultValue} />
    </div>
  </SettingsStackedField>
);
