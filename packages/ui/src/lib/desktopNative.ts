import { hasDesktopInvoke, invokeDesktop, isDesktopShell } from '@/lib/desktop';

type InvokeArgs = Record<string, unknown>;

export const invokeDesktopCommand = async <TValue = unknown>(
  command: string,
  args?: InvokeArgs,
): Promise<TValue> => {
  if (!hasDesktopInvoke()) {
    throw new Error('Desktop runtime is not available');
  }
  return invokeDesktop<TValue>(command, args) as Promise<TValue>;
};

/** Tells the window something it can do without: a browser or an older app ignores it. */
const tellWindow = async (command: string, args: InvokeArgs): Promise<void> => {
  if (!isDesktopShell()) return;
  await invokeDesktop(command, args).catch(() => undefined);
};

export const setDesktopWindowTitle = (title: string): Promise<void> => tellWindow('desktop_set_window_title', { title });

export interface DesktopWindowSessionReport {
  sessionId?: string | null;
  directory?: string | null;
  hostKey?: string | null;
}

export const reportDesktopWindowSession = ({ sessionId, directory, hostKey }: DesktopWindowSessionReport): Promise<void> =>
  tellWindow('desktop_set_window_session', {
    sessionId: sessionId ?? '',
    directory: directory ?? '',
    hostKey: hostKey ?? '',
  });

export const setDesktopWindowTheme = (themeMode?: string, themeVariant?: string): Promise<void> =>
  tellWindow('desktop_set_window_theme', { themeMode, themeVariant });
