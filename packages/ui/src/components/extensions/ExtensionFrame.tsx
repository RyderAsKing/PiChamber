import * as React from 'react';

import { useThemeSystem } from '@/contexts/useThemeSystem';
import { parseExtensionCommandName } from '@/lib/pi/extension-command';
import { EXTENSION_ITEM_ID_PATTERN, EXTENSION_PANEL_ID_PATTERN } from '@/lib/pi/extension-ui';
import { cn } from '@/lib/utils';
import { useSessionDirectory } from '@/sync/sync-context';
import { VISUAL_MESSAGE_KEY, buildVisualDocument, canOpenLink, pageUserActive, readVisualTheme } from '@/plugins/visuals/document';
import { pageHeightKey, rememberPageHeight, rememberedPageHeight } from '@/plugins/visuals/frameHeights';
import { useNearViewport } from '@/plugins/visuals/frameHooks';
import { PageFrame } from '@/plugins/visuals/VisualFrame';
import { runSessionCommand } from './runCommand';

/** A page's `run` and `open` count only right after a click in it, and at most this often. */
const ACTION_INTERVAL_MS = 250;
const MIN_HEIGHT = 40;
const MAX_INLINE_HEIGHT = 20_000;
const PLACEHOLDER_HEIGHT = 120;

interface ExtensionFrameProps {
    title: string;
    html: string;
    data: unknown;
    /** The panel row the page shows (`pichamber.item`), for list-then-detail pages. */
    item?: string | null;
    sessionId: string | null | undefined;
    /**
     * `inline`: the frame grows to fit its page (a tool view in the chat).
     * `fill`: it fills its box and the page scrolls (a panel).
     */
    layout: 'inline' | 'fill';
    /** Where `pichamber.open(panel, item)` goes; without it the page cannot open panels. */
    onOpenPanel?: (panel: string, item?: string) => void;
    className?: string;
}

type Seed = { data: unknown; item: string | null };

/**
 * The page's document, seeded with the state at build time, so the page has
 * its data as its scripts run. Rebuilt only when the page or theme changes:
 * new data goes in by message, so it never reloads the page.
 */
const usePage = (html: string, seed: Seed): { srcDoc: string; seeded: Seed } => {
    const { currentTheme } = useThemeSystem();
    const variant = currentTheme.metadata.variant;
    const themeId = currentTheme.metadata.id;
    const seedRef = React.useRef(seed);
    seedRef.current = seed;
    return React.useMemo(() => {
        // Read after the theme's CSS variables are applied for `themeId`.
        void themeId;
        const seeded = seedRef.current;
        const theme = readVisualTheme(document.documentElement, variant);
        return { srcDoc: buildVisualDocument({ html, theme, allowNetwork: false, extension: seeded }), seeded };
    }, [html, themeId, variant]);
};

const post = (frame: HTMLIFrameElement | null, message: Record<string, unknown>) => {
    try {
        frame?.contentWindow?.postMessage({ ...message, [VISUAL_MESSAGE_KEY]: true }, '*');
    } catch {
        // A frame that went away has nothing to tell.
    }
};

/**
 * An extension's own page (a tool view or panel `html`), in the sandboxed
 * frame Visuals pages use: no access to PiChamber, its storage or cookies,
 * and no network. The page gets the theme as CSS variables and
 * `window.pichamber`: its `data` and `item`, live, plus `run(command, args)`
 * and `open(panel, item)`, which the app honours only right after a click in
 * the page. `run` goes through the same route as a card button, so the
 * daemon runs only commands the session's extensions register.
 */
export const ExtensionFrame: React.FC<ExtensionFrameProps> = ({
    title,
    html,
    data,
    item = null,
    sessionId,
    layout,
    onOpenPanel,
    className,
}) => {
    const directory = useSessionDirectory(sessionId);
    const { srcDoc, seeded } = usePage(html, { data, item });
    const hostRef = React.useRef<HTMLDivElement | null>(null);
    const near = useNearViewport(hostRef);
    const mounted = layout === 'fill' || near;
    const [height, setHeight] = React.useState<number | null>(null);
    // The height this page had last time, until it reports one.
    const heightKey = React.useMemo(() => pageHeightKey(html), [html]);
    const handleHeight = React.useCallback((next: number) => {
        const fitted = Math.min(MAX_INLINE_HEIGHT, Math.max(MIN_HEIGHT, next));
        rememberPageHeight(heightKey, fitted);
        setHeight(fitted);
    }, [heightKey]);

    // What the loaded page has; null until it says it is ready.
    const frameRef = React.useRef<HTMLIFrameElement | null>(null);
    const sentRef = React.useRef<Seed | null>(null);
    const latestRef = React.useRef<Seed>({ data, item });
    latestRef.current = { data, item };
    const lastActionAtRef = React.useRef(0);
    const openRef = React.useRef(onOpenPanel);
    openRef.current = onOpenPanel;

    // A new document starts over: it is seeded, and not ready yet.
    React.useEffect(() => {
        sentRef.current = null;
    }, [srcDoc]);

    const sync = React.useCallback(() => {
        const sent = sentRef.current;
        if (!sent) return;
        const latest = latestRef.current;
        if (latest.data !== sent.data) post(frameRef.current, { type: 'data', data: latest.data });
        if (latest.item !== sent.item) post(frameRef.current, { type: 'item', item: latest.item });
        sentRef.current = latest;
    }, []);

    React.useEffect(() => {
        sync();
    }, [data, item, sync]);

    const handleMessage = React.useCallback((message: Record<string, unknown>, frame: HTMLIFrameElement) => {
        if (message.type === 'ready') {
            frameRef.current = frame;
            sentRef.current = seeded;
            sync();
            return;
        }
        if (message.type !== 'run' && message.type !== 'open-panel') return;
        const now = Date.now();
        // The click must be in the page: its outer document says so. The
        // app's own activation would also count a click or key press
        // anywhere in PiChamber, and a page can take focus without one.
        // A browser that cannot tell runs nothing for the page.
        const allowed = canOpenLink({
            frameFocused: frame.ownerDocument.activeElement === frame,
            userActive: pageUserActive(message) ?? false,
            now,
            lastOpenAt: lastActionAtRef.current,
            intervalMs: ACTION_INTERVAL_MS,
        });
        if (message.type === 'open-panel') {
            const panel = typeof message.panel === 'string' && EXTENSION_PANEL_ID_PATTERN.test(message.panel) ? message.panel : null;
            const target = typeof message.item === 'string' && EXTENSION_ITEM_ID_PATTERN.test(message.item) ? message.item : undefined;
            if (!allowed || !panel || !openRef.current) return;
            lastActionAtRef.current = now;
            openRef.current(panel, target);
            return;
        }
        const id = message.id;
        const reply = (ok: boolean, error?: string) => post(frame, { type: 'result', id, ok, ...(error ? { error } : {}) });
        const command = parseExtensionCommandName(message.command);
        const refusal = !allowed
            ? 'A command runs only right after a click in the page'
            : !command ? 'Not a command name' : !sessionId ? 'No session to run it in' : null;
        if (refusal || !command || !sessionId) {
            reply(false, refusal ?? undefined);
            return;
        }
        lastActionAtRef.current = now;
        const args = typeof message.args === 'string' ? message.args : undefined;
        runSessionCommand({ sessionId, directory, command, args }).then(
            (result) => reply(result.ran, result.ran ? undefined : 'The command did not run'),
            () => reply(false, 'The command did not run'),
        );
    }, [directory, seeded, sessionId, sync]);

    if (layout === 'fill') {
        return (
            <div ref={hostRef} className={cn('flex min-h-0 flex-1 flex-col', className)} data-extension-frame="fill">
                <PageFrame title={title} srcDoc={srcDoc} className="min-h-0 flex-1" onPageMessage={handleMessage} />
            </div>
        );
    }
    const shown = height ?? rememberedPageHeight(heightKey) ?? PLACEHOLDER_HEIGHT;
    // Pulled out by the page's 8px gutter, so its content lines up with the reply text.
    return (
        <div ref={hostRef} className={cn('-mx-2', className)} style={{ height: shown }} data-extension-frame="inline">
            {mounted ? (
                <PageFrame
                    title={title}
                    srcDoc={srcDoc}
                    style={{ height: shown }}
                    onHeight={handleHeight}
                    onPageMessage={handleMessage}
                />
            ) : null}
        </div>
    );
};
