let resolveBoot = () => {};

/**
 * Resolves once the saved settings are applied. They load after the page and
 * change sizes, so the splash (`useFontsReady`) waits for them.
 */
export const appBootReadyPromise = new Promise<void>((resolve) => { resolveBoot = resolve; });

export const markAppBootReady = (): void => resolveBoot();
