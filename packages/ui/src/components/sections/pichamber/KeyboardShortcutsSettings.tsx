import React from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  SettingsSection,
  SettingsFieldRow,
} from '@/components/sections/shared/SettingsSection';
import { useUIStore } from '@/stores/useUIStore';
import { isDesktopShell } from '@/lib/desktop';
import { cn } from '@/lib/utils';
import {
  comboFromKeyEvent,
  combosConflict,
  formatShortcutForDisplay,
  getCustomizableShortcutActions,
  getEffectiveShortcutCombo,
  getEffectiveShortcutPrefix,
  getShortcutAction,
  isRiskyBrowserShortcut,
  normalizeCombo,
  UNASSIGNED_SHORTCUT,
  type ShortcutCombo,
} from '@/lib/shortcuts';

const labelOf = (id: string): string => getShortcutAction(id)?.label ?? id;

const without = (combos: Record<string, ShortcutCombo>, id: string) =>
  Object.fromEntries(Object.entries(combos).filter(([other]) => other !== id));

const NOTE_CLASS = 'mb-2 rounded-lg border border-[var(--status-warning-border)] bg-[var(--status-warning-background)] p-3 typography-meta text-foreground';

const ACTIONS = getCustomizableShortcutActions();

/** What an action listens for: a combo, or for the panel switch the keys held while pressing a digit. */
const effectiveCombo = (id: string, overrides: Record<string, ShortcutCombo>): ShortcutCombo =>
  (id === 'switch_context_surface' ? getEffectiveShortcutPrefix : getEffectiveShortcutCombo)(id, overrides);

/** Settings → Shortcuts: record a combo for an action, then save it. */
export const KeyboardShortcutsSettings: React.FC = () => {
  const overrides = useUIStore((state) => state.shortcutOverrides);
  const setOverrides = useUIStore((state) => state.setShortcutOverrides);
  const [recordingId, setRecordingId] = React.useState<string | null>(null);
  const [drafts, setDrafts] = React.useState<Record<string, ShortcutCombo>>({});
  /** A combo another action has, waiting for a yes. */
  const [taken, setTaken] = React.useState<{ id: string; combo: ShortcutCombo; by: string } | null>(null);
  const [isRisky, setIsRisky] = React.useState(false);

  const isBrowserRisky = (combo: ShortcutCombo): boolean => !isDesktopShell() && isRiskyBrowserShortcut(combo);

  const settle = (next: Record<string, ShortcutCombo>, id: string, risky = false) => {
    setOverrides(next);
    setDrafts((all) => without(all, id));
    setTaken(null);
    setIsRisky(risky);
  };
  const save = (id: string, combo: ShortcutCombo) => {
    const by = ACTIONS.find((action) => action.id !== id && combosConflict(effectiveCombo(action.id, overrides), combo))?.id;
    if (by) setTaken({ id, combo, by });
    else settle({ ...overrides, [id]: combo }, id, isBrowserRisky(combo));
  };

  return (
    <SettingsSection
      settingsItem="shortcuts.keyboard-shortcuts"
      title={"Keyboard shortcuts"}
      divider={false}
      info={"Capture a new key combo, save it, and bindings will update immediately."}
      headerAction={(
        <Button
          type="button"
          variant="outline"
          size="xs"
          className="!font-normal"
          onClick={() => {
            setOverrides({});
            setDrafts({});
            setTaken(null);
            setIsRisky(false);
          }}
        >
          {"Reset all"}
        </Button>
      )}
    >
      {taken ? (
        <div role="alert" className={cn(NOTE_CLASS, 'flex flex-col @xl:flex-row @xl:items-center justify-between gap-3')}>
          <span>{`${formatShortcutForDisplay(taken.combo)} is already used by "${labelOf(taken.by)}". Use it here and leave that without a shortcut?`}</span>
          <div className="flex gap-2 shrink-0">
            <Button
              type="button"
              size="xs"
              className="!font-normal"
              onClick={() => settle({ ...overrides, [taken.by]: UNASSIGNED_SHORTCUT, [taken.id]: taken.combo }, taken.id, isBrowserRisky(taken.combo))}
            >
              {"Overwrite"}
            </Button>
            <Button type="button" size="xs" className="!font-normal" variant="ghost" onClick={() => setTaken(null)}>{"Cancel"}</Button>
          </div>
        </div>
      ) : null}
      {isRisky ? (
        <div role="status" className={NOTE_CLASS}>{"This shortcut can conflict with browser defaults. It is still saved."}</div>
      ) : null}

      <div>
        {ACTIONS.map(({ id }, index) => {
          const isPrefix = id === 'switch_context_surface';
          const draft = drafts[id];
          const shown = draft ?? effectiveCombo(id, overrides);
          const isUnassigned = shown === '' || normalizeCombo(shown) === UNASSIGNED_SHORTCUT;
          return (
            <div key={id} className={cn("py-1.5", index > 0 && "border-t border-border/40")}>
              <SettingsFieldRow label={labelOf(id)} alignEnd={false} controlClassName="flex-wrap">
                <Input
                  readOnly
                  aria-label={`Shortcut: ${labelOf(id)}`}
                  value={recordingId === id ? "Press keys..." : `${formatShortcutForDisplay(shown)}${isPrefix && !isUnassigned ? ' + 1…0' : ''}`}
                  onFocus={() => setRecordingId(id)}
                  onBlur={() => setRecordingId(null)}
                  onKeyDown={(event) => {
                    const combo = comboFromKeyEvent(event, { modifiersAlone: isPrefix });
                    // Tab goes on to the next control.
                    if (!combo && event.key === 'Tab') return;
                    event.preventDefault();
                    event.stopPropagation();
                    if (event.key === 'Escape') setRecordingId(null);
                    else if (combo) {
                      setDrafts({ ...drafts, [id]: combo });
                      setRecordingId(null);
                      setTaken(null);
                    }
                  }}
                  className="h-7 w-40 min-w-0 typography-ui-label text-center"
                />
                <Button
                  type="button"
                  variant="secondary"
                  size="xs"
                  className="!font-normal"
                  onClick={() => save(id, draft)}
                  disabled={draft === undefined || combosConflict(draft, effectiveCombo(id, overrides))}
                >
                  {"Save changes"}
                </Button>
                <Button
                  type="button"
                  size="xs"
                  className="!font-normal"
                  variant="ghost"
                  onClick={() => settle({ ...overrides, [id]: UNASSIGNED_SHORTCUT }, id)}
                  disabled={isUnassigned && draft === undefined}
                >
                  {"Clear"}
                </Button>
                <Button
                  type="button"
                  size="xs"
                  className="!font-normal"
                  variant="ghost"
                  onClick={() => settle(without(overrides, id), id)}
                >
                  {"Reset"}
                </Button>
              </SettingsFieldRow>
            </div>
          );
        })}
      </div>
    </SettingsSection>
  );
};
