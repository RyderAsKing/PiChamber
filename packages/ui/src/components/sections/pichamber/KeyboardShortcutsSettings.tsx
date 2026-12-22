import React from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  SettingsSection,
  SettingsFieldRow,
} from '@/components/sections/shared/SettingsSection';
import { useUIStore } from '@/stores/useUIStore';
import { cn } from '@/lib/utils';
import {
  comboFromKeyEvent,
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

const SHORTCUT_ACTION_LABELS: Record<string, string> = {
  "add_selection_to_chat": "Add selection to chat",
  "cycle_agent": "Cycle agent",
  "cycle_draft_folder": "Cycle draft folder",
  "cycle_favorite_model_backward": "Cycle favorite model backward",
  "cycle_favorite_model_forward": "Cycle favorite model forward",
  "cycle_session_folder": "Cycle session folder",
  "cycle_theme": "Cycle theme",
  "focus_input": "Focus input",
  "new_chat": "New session",
  "new_mini_chat": "New Mini Chat window",
  "open_command_palette": "Open command palette",
  "open_help": "Open keyboard shortcuts",
  "open_model_selector": "Open model selector",
  "open_right_sidebar": "Open right sidebar",
  "open_settings": "Open settings",
  "open_timeline_dialog": "Open conversation timeline",
  "switch_context_surface": "Switch context panel surface",
  "toggle_services_menu": "Toggle services menu",
  "toggle_sidebar": "Toggle sidebar",
  "toggle_terminal": "Toggle terminal dock",
};

const labelOf = (id: string): string => SHORTCUT_ACTION_LABELS[id] ?? getShortcutAction(id)?.label ?? id;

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

  const settle = (next: Record<string, ShortcutCombo>, id: string, risky = false) => {
    setOverrides(next);
    setDrafts((all) => without(all, id));
    setTaken(null);
    setIsRisky(risky);
  };
  const save = (id: string, combo: ShortcutCombo) => {
    const by = ACTIONS.find((action) => action.id !== id && normalizeCombo(effectiveCombo(action.id, overrides)) === combo)?.id;
    if (by) setTaken({ id, combo, by });
    else settle({ ...overrides, [id]: combo }, id, isRiskyBrowserShortcut(combo));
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
              onClick={() => settle({ ...overrides, [taken.by]: UNASSIGNED_SHORTCUT, [taken.id]: taken.combo }, taken.id, isRiskyBrowserShortcut(taken.combo))}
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
              <SettingsFieldRow label={labelOf(id)} alignEnd={false}>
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
                  disabled={draft === undefined || draft === normalizeCombo(effectiveCombo(id, overrides))}
                >
                  {"Save changes"}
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
