import React from 'react';

import { isDrawioFile } from '@/lib/fileTypes';

export type FileFormat = 'markdown' | 'html' | 'json' | 'diagram' | 'text';
/** As what it is (a page, a tree, a diagram, a read-only listing), or as text to edit. */
export type ViewMode = 'preview' | 'edit';

const FORMATS: Record<string, FileFormat> = {
  md: 'markdown', markdown: 'markdown', html: 'html', htm: 'html', json: 'json', jsonc: 'json', json5: 'json', geojson: 'json',
};
const getFileFormat = (path: string): FileFormat => (
  isDrawioFile(path) ? 'diagram' : FORMATS[path.toLowerCase().split('.').pop() ?? ''] ?? 'text'
);

/** Where the last choice is kept, for the next file of the format, and what it is called there. */
const STORED: Partial<Record<FileFormat, [key: string, preview: string, edit: string]>> = {
  markdown: ['pichamber:files:md-viewer-mode', 'preview', 'edit'],
  html: ['pichamber:files:html-viewer-mode', 'preview', 'edit'],
  json: ['pichamber:files:json-viewer-mode', 'tree', 'text'],
};
const chosen = new Map<string, ViewMode>();

const readStored = (format: FileFormat): ViewMode => {
  const [key, preview] = STORED[format] ?? [];
  try {
    return key && localStorage.getItem(key) === preview ? 'preview' : 'edit';
  } catch {
    return 'edit';
  }
};

/** How one file is shown. `choose` is the user's choice, and is remembered; `show` lasts while the file is open. */
export function useViewMode(path: string) {
  const format = getFileFormat(path);
  const [mode, show] = React.useState(() => chosen.get(path) ?? readStored(format));
  const choose = (next: ViewMode) => {
    chosen.set(path, next);
    const [key, preview, edit] = STORED[format] ?? [];
    try {
      if (key && preview && edit) localStorage.setItem(key, next === 'preview' ? preview : edit);
    } catch {
      // Storage is optional.
    }
    show(next);
  };
  return { format, mode, show, choose };
}
