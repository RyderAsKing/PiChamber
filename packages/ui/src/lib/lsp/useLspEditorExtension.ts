import React from 'react';
import type { Extension } from '@codemirror/state';

import { resolveLspEditorExtension, showErrorOnce } from './resolveLspEditorExtension';
import { subscribeLspServerCatalog } from './serverCatalog';

export { clearLspServerCatalogCache } from './serverCatalog';

type LspEditorExtensionOptions = {
  directory: string | null;
  filePath: string | null;
  active: boolean;
};

/**
 * Attach the LSP plugins for the active file while it is being edited. Returns
 * `null` until a trusted directory with a matching installed server exists.
 */
export const useLspEditorExtension = ({ directory, filePath, active }: LspEditorExtensionOptions): Extension[] | null => {
  const [extension, setExtension] = React.useState<Extension[] | null>(null);
  const releaseRef = React.useRef<(() => void) | null>(null);
  const [catalogRevision, setCatalogRevision] = React.useState(0);

  React.useEffect(() => {
    const listener = () => setCatalogRevision((revision) => revision + 1);
    return subscribeLspServerCatalog(listener);
  }, []);

  React.useEffect(() => {
    const releaseCurrent = (): void => {
      const release = releaseRef.current;
      releaseRef.current = null;
      release?.();
    };

    releaseCurrent();
    setExtension(null);
    if (!active || !directory || !filePath) return;

    const controller = new AbortController();
    let cancelled = false;

    void resolveLspEditorExtension({ directory, filePath }, controller.signal)
      .then((handle) => {
        if (!handle) return;
        if (cancelled || controller.signal.aborted) {
          // The effect was cleaned up while acquiring: never leak the acquire.
          handle.release();
          return;
        }
        releaseRef.current = handle.release;
        setExtension(handle.extension);
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        showErrorOnce(
          `${directory}:load`,
          error instanceof Error ? error.message : 'Could not start the language server',
        );
      });

    return () => {
      cancelled = true;
      controller.abort();
      releaseCurrent();
    };
  }, [active, directory, filePath, catalogRevision]);

  return extension;
};
