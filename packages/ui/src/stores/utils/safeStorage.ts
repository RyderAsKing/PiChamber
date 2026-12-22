import type { PersistStorage, StorageValue } from 'zustand/middleware';

/** Browser storage that never throws: it falls back to memory when the browser refuses a read or a write. */
export type SafeStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

const createSafeStorage = (name: 'localStorage' | 'sessionStorage'): SafeStorage => {
    let base: Storage | null = null;
    try {
        base = typeof window === 'undefined' ? null : window[name] ?? null;
    } catch {
        // Blocked storage: everything stays in memory.
    }
    /** What the browser would not take; null hides a value it would not remove. These win over what it holds. */
    const overrides = new Map<string, string | null>();

    const removeItem = (key: string): void => {
        try {
            if (!base) throw new Error('No browser storage');
            base.removeItem(key);
            overrides.delete(key);
        } catch {
            overrides.set(key, null);
        }
    };

    return {
        getItem: (key) => {
            const override = overrides.get(key);
            if (override !== undefined) return override;
            try {
                return base?.getItem(key) ?? null;
            } catch {
                return null;
            }
        },
        setItem: (key, value) => {
            try {
                if (!base) throw new Error('No browser storage');
                base.setItem(key, value);
                overrides.delete(key);
            } catch {
                // An older saved value must not come back after a reload.
                removeItem(key);
                overrides.set(key, value);
            }
        },
        removeItem,
    };
};

const once = <T>(make: () => T): (() => T) => {
    let made: T | undefined;
    return () => (made ??= make());
};

export const getSafeStorage = once(() => createSafeStorage('localStorage'));
export const getSafeSessionStorage = once(() => createSafeStorage('sessionStorage'));

const deferredFlushers = new Set<() => void>();

const listenForPageEnd = once(() => {
    if (typeof window === 'undefined') return true;
    const flushAll = () => deferredFlushers.forEach((flush) => flush());
    window.addEventListener('pagehide', flushAll, { capture: true });
    window.addEventListener('beforeunload', flushAll, { capture: true });
    if (typeof document !== 'undefined') {
        document.addEventListener('visibilitychange', () => {
            if (document.visibilityState === 'hidden') flushAll();
        });
        document.addEventListener('freeze', flushAll);
    }
    return true;
});

/** Holds writes until the current task is done or the page goes away, so bursts serialize and save once per key. */
const createDeferredWrites = <T>(serialize: (value: T) => string) => {
    /** null stands for a removal. */
    const pending = new Map<string, T | null>();
    let timer: ReturnType<typeof setTimeout> | undefined;

    const flush = (): void => {
        clearTimeout(timer);
        timer = undefined;
        const writes = [...pending];
        pending.clear();
        for (const [key, value] of writes) {
            try {
                if (value === null) getSafeStorage().removeItem(key);
                else getSafeStorage().setItem(key, serialize(value));
            } catch (error) {
                console.error('Failed to persist deferred storage value', error);
            }
        }
    };
    deferredFlushers.add(flush);
    listenForPageEnd();

    const put = (key: string, value: T | null): void => {
        pending.set(key, value);
        timer ??= setTimeout(flush, 0);
    };
    return { pending, put };
};

export const getDeferredSafeStorage = once((): SafeStorage => {
    const { pending, put } = createDeferredWrites<string>((value) => value);
    return {
        getItem: (key) => (pending.has(key) ? pending.get(key) ?? null : getSafeStorage().getItem(key)),
        setItem: put,
        removeItem: (key) => put(key, null),
    };
});

export const createDeferredSafeJSONStorage = <S>(): PersistStorage<S> => {
    const { pending, put } = createDeferredWrites<StorageValue<S>>((value) => JSON.stringify(value));
    return {
        getItem: (name) => {
            if (pending.has(name)) return pending.get(name) ?? null;
            const saved = getSafeStorage().getItem(name);
            if (saved === null) return null;
            try {
                return JSON.parse(saved) as StorageValue<S>;
            } catch {
                getSafeStorage().removeItem(name);
                return null;
            }
        },
        setItem: put,
        removeItem: (name) => put(name, null),
    };
};
