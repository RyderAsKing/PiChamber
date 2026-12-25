import type { ProjectEntry } from '@/lib/api/types';
import { createProjectIdFromPath } from '@/lib/projectId';

const HEX_COLOR_PATTERN = /^#(?:[\da-fA-F]{3}|[\da-fA-F]{6})$/;

const text = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

const time = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;

/** A `provider/model` reference, or undefined when it is not one. */
export const normalizeDefaultModel = (value: unknown): string | undefined => {
  const model = text(value);
  const slash = model.indexOf('/');
  return slash > 0 && slash < model.length - 1 ? model : undefined;
};

export const normalizeIconBackground = (value: unknown): string | null => {
  const color = text(value);
  return HEX_COLOR_PATTERN.test(color) ? color.toLowerCase() : null;
};

const readIconImage = (value: unknown): ProjectEntry['iconImage'] | undefined => {
  if (value === null) return null;
  if (!value || typeof value !== 'object') return undefined;
  const image = value as Record<string, unknown>;
  const mime = text(image.mime);
  const updatedAt = Math.round(time(image.updatedAt) ?? 0);
  if (!mime || !updatedAt || (image.source !== 'custom' && image.source !== 'auto')) return undefined;
  return { mime, updatedAt, source: image.source };
};

/** `/` between folders and none at the end, except for `/` itself and a drive: `C:` alone is not its root. */
export const normalizeFolderPath = (value: string): string => {
  const path = value.trim().replace(/\\/g, '/');
  return path.length > 1 ? path.replace(/\/+$/, '').replace(/^[a-z]:$/i, '$&/') : path;
};

/** The folder list from a settings document or the browser's copy of one: repeats and entries without a path are left out. */
export const readProjectEntries = (
  value: unknown,
  normalizePath: (path: string) => string = normalizeFolderPath,
): ProjectEntry[] => {
  if (!Array.isArray(value)) return [];
  const projects = new Map<string, ProjectEntry>();
  for (const entry of value) {
    if (!entry || typeof entry !== 'object') continue;
    const saved = entry as Record<string, unknown>;
    const path = normalizePath(text(saved.path));
    const id = createProjectIdFromPath(path);
    if (!id || projects.has(id)) continue;

    const fields: Omit<ProjectEntry, 'id' | 'path'> = {
      label: text(saved.label) || undefined,
      icon: text(saved.icon) || undefined,
      iconImage: readIconImage(saved.iconImage),
      color: text(saved.color) || undefined,
      defaultModel: normalizeDefaultModel(saved.defaultModel),
      iconBackground: saved.iconBackground === null ? null : normalizeIconBackground(saved.iconBackground) ?? undefined,
      addedAt: time(saved.addedAt),
      lastOpenedAt: time(saved.lastOpenedAt),
      sidebarCollapsed: typeof saved.sidebarCollapsed === 'boolean' ? saved.sidebarCollapsed : undefined,
    };
    const known = Object.fromEntries(Object.entries(fields).filter(([, field]) => field !== undefined));
    projects.set(id, { id, path, ...known });
  }
  return [...projects.values()];
};
