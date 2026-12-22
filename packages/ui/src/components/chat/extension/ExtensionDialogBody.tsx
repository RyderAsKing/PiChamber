import * as React from 'react';

import { AnsiText } from '@/components/chat/AnsiText';
import { MAX_CHOICE_NOTE_CHARS, type DialogAnswer } from '@/components/chat/extensionDialogRespond';
import { Button } from '@/components/ui/button';
import { Kbd } from '@/components/ui/KeyHints';
import { Radio } from '@/components/ui/radio';
import { stripAnsi } from '@/lib/pi/ansi';
import type { PiExtensionDialogPayload } from '@/lib/pi/protocol';
import { cn } from '@/lib/utils';

/** One row of a `select` or `choose` dialog, with the value its answer carries. */
export interface DialogOption {
  value: string;
  label: string;
  description?: string;
}

const CONTROL_CLASS = 'w-full rounded-md border bg-transparent text-sm focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-interactive-focusRing';
const plainPlaceholder = (text: string | undefined): string => stripAnsi(text ?? '');
const ignoreRadioChange = (): void => {};

export const OptionList: React.FC<{
  name: string;
  options: DialogOption[];
  highlighted: number;
  onHighlight: (index: number) => void;
  onPick: (index: number) => void;
}> = ({ name, options, highlighted, onHighlight, onPick }) => (
  // Rows bleed into the card padding so the radios line up with the text above.
  <div className="-mx-2 flex max-h-60 flex-col overflow-y-auto" role="listbox" aria-label={name}>
    {options.map((option, index) => {
      const isHighlighted = index === highlighted;
      return (
        <button
          key={index}
          type="button"
          role="option"
          aria-selected={isHighlighted}
          tabIndex={isHighlighted ? 0 : -1}
          onMouseEnter={() => onHighlight(index)}
          onFocus={() => onHighlight(index)}
          onClick={() => onPick(index)}
          className={cn(
            'flex w-full items-start gap-2.5 rounded-xl px-2 py-1.5 text-left outline-none',
            'focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-interactive-focusRing',
            isHighlighted && 'bg-interactive-hover',
          )}
        >
          {/* h-5 matches the label's first line box, so the radio and key stay on it when the label wraps. */}
          <span className="flex h-5 shrink-0 items-center">
            <Radio checked={isHighlighted} onChange={ignoreRadioChange} decorative />
          </span>
          <span className="min-w-0 flex-1 break-words">
            <span className={cn('block typography-ui-label', isHighlighted || option.description ? 'text-foreground' : 'text-muted-foreground')}>
              <AnsiText text={option.label} />
            </span>
            {option.description ? (
              <span className="block typography-meta text-muted-foreground"><AnsiText text={option.description} /></span>
            ) : null}
          </span>
          {index < 9 ? <span className="flex h-5 shrink-0 items-center"><Kbd>{index + 1}</Kbd></span> : null}
        </button>
      );
    })}
  </div>
);

export const NoteInput: React.FC<{ value: string; onChange: (note: string) => void }> = ({ value, onChange }) => (
  <input
    type="text"
    value={value}
    onChange={(event) => onChange(event.target.value)}
    placeholder="Add a note (optional)"
    aria-label="Note to send with your choice"
    maxLength={MAX_CHOICE_NOTE_CHARS}
    className={cn(CONTROL_CLASS, 'mt-2 px-2.5 py-1.5')}
  />
);

interface BodyProps {
  request: PiExtensionDialogPayload;
  onRespond: (answer: DialogAnswer) => void;
}

export const ConfirmBody: React.FC<Pick<BodyProps, 'onRespond'>> = ({ onRespond }) => (
  <div className="flex items-center justify-end gap-2">
    <Button type="button" variant="outline" size="sm" onClick={() => onRespond({ confirmed: false, cancelled: true })}>No (N)</Button>
    <Button type="button" variant="default" size="sm" onClick={() => onRespond({ confirmed: true })}>Yes (Y)</Button>
  </div>
);

const SubmitRow: React.FC<{ onCancel: () => void; disabled?: boolean }> = ({ onCancel, disabled }) => (
  <div className="mt-2.5 flex justify-end gap-2">
    <Button type="button" variant="ghost" size="sm" onClick={onCancel}>Cancel</Button>
    <Button type="submit" variant="default" size="sm" disabled={disabled}>Submit</Button>
  </div>
);

/** `input`, one line sent with Enter, and `editor`, a text sent with Ctrl/Cmd+Enter. */
export const TextBody: React.FC<BodyProps & { name: string }> = ({ request, onRespond, name }) => {
  const isEditor = request.method === 'editor';
  const [value, setValue] = React.useState(isEditor ? request.prefill ?? '' : '');
  const field = {
    value,
    onChange: (event: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => setValue(event.target.value),
    placeholder: plainPlaceholder(request.placeholder),
    'aria-label': name,
    'data-dialog-text': true,
  };
  return (
    <form onSubmit={(event) => { event.preventDefault(); onRespond({ value }); }}>
      {isEditor ? (
        <textarea
          {...field}
          rows={4}
          className={cn(CONTROL_CLASS, 'resize-y p-2')}
          onKeyDown={(event) => {
            if (event.key !== 'Enter' || !(event.metaKey || event.ctrlKey)) return;
            event.preventDefault();
            onRespond({ value });
          }}
        />
      ) : <input {...field} type="text" className={cn(CONTROL_CLASS, 'px-2.5 py-1.5')} />}
      <SubmitRow onCancel={() => onRespond({ cancelled: true })} disabled={!isEditor && value.trim() === ''} />
    </form>
  );
};

type FormField = NonNullable<PiExtensionDialogPayload['fields']>[number];

const initialValue = (field: FormField): string => {
  if (field.type === 'checkbox') return field.initial === 'true' ? 'true' : 'false';
  return field.initial ?? (field.type === 'select' ? field.options?.[0] : undefined) ?? '';
};

const fieldProblem = (field: FormField, value: string): 'missing' | 'number' | null => {
  if (value === '') return field.required ? 'missing' : null;
  if (field.type !== 'number') return null;
  const number = Number(value);
  return Number.isFinite(number) && number >= (field.min ?? -Infinity) && number <= (field.max ?? Infinity) ? null : 'number';
};

const FormControl: React.FC<{ field: FormField; value: string; invalid: boolean; onChange: (value: string) => void }> = ({ field, value, invalid, onChange }) => {
  const props = {
    value,
    onChange: (event: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>) => onChange(event.target.value),
    'aria-invalid': invalid || undefined,
    className: cn(CONTROL_CLASS, 'p-1.5'),
  };
  const placeholder = plainPlaceholder(field.placeholder);
  if (field.type === 'select') {
    return <select {...props}>{(field.options ?? []).map((option) => <option key={option} value={option}>{option}</option>)}</select>;
  }
  if (field.type === 'textarea') return <textarea {...props} rows={2} placeholder={placeholder} />;
  if (field.type === 'number') return <input {...props} type="number" min={field.min} max={field.max} placeholder={placeholder} />;
  return <input {...props} type="text" placeholder={placeholder} />;
};

export const FormBody: React.FC<BodyProps> = ({ request, onRespond }) => {
  const fields = request.fields ?? [];
  const [values, setValues] = React.useState<Record<string, string>>(
    () => Object.fromEntries(fields.map((field) => [field.id, initialValue(field)])),
  );
  const [submitted, setSubmitted] = React.useState(false);
  const problems = new Map(fields.flatMap((field) => {
    const problem = fieldProblem(field, values[field.id] ?? '');
    return problem ? [[field.id, problem] as const] : [];
  }));
  const kinds = new Set(problems.values());

  return (
    <form
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        setSubmitted(true);
        if (problems.size === 0) onRespond({ values });
      }}
    >
      <div className="flex max-h-60 flex-col gap-2.5 overflow-y-auto">
        {fields.map((field) => {
          const value = values[field.id] ?? '';
          const setValue = (next: string) => setValues((previous) => ({ ...previous, [field.id]: next }));
          if (field.type === 'checkbox') {
            return (
              <label key={field.id} className="flex items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={value === 'true'}
                  onChange={(event) => setValue(String(event.target.checked))}
                  className="size-4"
                />
                <span><AnsiText text={field.label} /></span>
              </label>
            );
          }
          return (
            <label key={field.id} className="flex flex-col gap-1 text-sm">
              <span className="text-xs font-medium text-foreground">
                <AnsiText text={field.label} />
                {field.required ? <span aria-hidden="true" className="text-status-error"> *</span> : null}
              </span>
              <FormControl field={field} value={value} invalid={submitted && problems.has(field.id)} onChange={setValue} />
            </label>
          );
        })}
      </div>
      {submitted && kinds.size > 0 ? (
        <p role="alert" className="mt-2 text-xs text-status-error">
          {kinds.size === 2
            ? 'Fill in all required fields and enter valid numbers within the allowed range before submitting.'
            : kinds.has('number')
              ? 'Enter valid numbers within the allowed range before submitting.'
              : 'Fill in all required fields before submitting.'}
        </p>
      ) : null}
      <SubmitRow onCancel={() => onRespond({ cancelled: true })} />
    </form>
  );
};
