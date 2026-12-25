import { isRecord } from '@/lib/isRecord';
import type { PiComposerControl } from '@/lib/pi/protocol';
import { getSafeStorage } from '@/stores/utils/safeStorage';

/**
 * The composer controls a folder's Pi extensions last declared, kept in
 * localStorage per server and folder. A new-session draft draws them while
 * its draft session starts, then the runtime's own controls replace them.
 * They are only a picture of the last state: a click on one waits for the
 * runtime and runs there.
 */

const STORAGE_KEY = 'pichamber:remembered-composer-controls:v1';
/** Folders kept; the least recently seen go first. */
const MAX_FOLDERS = 40;

interface RememberedEntry {
  controls: PiComposerControl[];
  at: number;
}

type RememberedMap = Record<string, RememberedEntry>;

const folderKey = (runtimeKey: string, directory: string): string => `${runtimeKey}\n${directory}`;

const isString = (value: unknown): value is string => typeof value === 'string' && value.length > 0;

/** Every entry of a cycle's or menu's list can be drawn and run. */
const isList = (value: unknown): boolean => (
  Array.isArray(value) && value.length > 0
  && value.every((item) => isRecord(item) && isString(item.label) && isString(item.command))
);

/** A stored control is used only when it still has the shape the composer draws. */
const isRememberedControl = (value: unknown): value is PiComposerControl => {
  if (!isRecord(value) || !isString(value.id) || !isString(value.label)) return false;
  switch (value.kind) {
    case 'toggle': return typeof value.value === 'boolean' && isString(value.command);
    case 'action': return isString(value.command);
    case 'menu': return isList(value.items);
    case 'cycle': return isList(value.options);
    default: return false;
  }
};

const readAll = (): RememberedMap => {
  try {
    const parsed: unknown = JSON.parse(getSafeStorage().getItem(STORAGE_KEY) ?? '{}');
    if (!isRecord(parsed)) return {};
    return Object.fromEntries(Object.entries(parsed).flatMap(([key, entry]) => (
      isRecord(entry) && Array.isArray(entry.controls) && typeof entry.at === 'number'
        ? [[key, { controls: entry.controls.filter(isRememberedControl), at: entry.at }]]
        : []
    )));
  } catch {
    return {};
  }
};

const writeAll = (map: RememberedMap): void => {
  const kept = Object.entries(map).sort((a, b) => b[1].at - a[1].at).slice(0, MAX_FOLDERS);
  getSafeStorage().setItem(STORAGE_KEY, JSON.stringify(Object.fromEntries(kept)));
};

/** What the folder's extensions last declared, or none when nothing is known. */
export const readRememberedControls = (runtimeKey: string, directory: string | null | undefined): PiComposerControl[] => {
  if (!directory) return [];
  return readAll()[folderKey(runtimeKey, directory)]?.controls ?? [];
};

/**
 * Remember what a folder's extensions declared. A draft session's set is
 * authoritative, empty included (an extension removed since). An open
 * session's set is remembered only when it has controls: an older session
 * may simply not have reported them yet.
 */
export const rememberControls = (
  runtimeKey: string,
  directory: string | null | undefined,
  controls: readonly PiComposerControl[],
  { authoritative }: { authoritative: boolean },
): void => {
  if (!directory || (!authoritative && controls.length === 0)) return;
  const map = readAll();
  const key = folderKey(runtimeKey, directory);
  if (JSON.stringify(map[key]?.controls) === JSON.stringify(controls)) return;
  map[key] = { controls: [...controls], at: Date.now() };
  writeAll(map);
};
