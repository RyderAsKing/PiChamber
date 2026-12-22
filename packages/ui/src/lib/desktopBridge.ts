import type { RuntimeAPIs } from '@/lib/api/types';
import { getRuntimeApiBaseUrl, getRuntimeKey } from '@/lib/runtime-switch';
import { getRegisteredRuntimeAPIs } from '@/contexts/runtimeAPIRegistry';
import type { DesktopBridgeGlobal, ElectronRuntimeGlobal } from './desktopTypes';

const getElectronRuntime = (): ElectronRuntimeGlobal | null => {
  if (typeof window === 'undefined') return null;
  return (window as unknown as { __PICHAMBER_ELECTRON__?: ElectronRuntimeGlobal }).__PICHAMBER_ELECTRON__ ?? null;
};

export const getDesktopBridge = (): DesktopBridgeGlobal | null => {
  if (typeof window === 'undefined') return null;
  return (window as unknown as { __PICHAMBER_DESKTOP__?: DesktopBridgeGlobal }).__PICHAMBER_DESKTOP__ ?? null;
};

export const isElectronShell = (): boolean => getElectronRuntime()?.runtime === 'electron';

export const getElectronPlatform = (): string | null => {
  if (typeof window === 'undefined') return null;
  const platform = (window as unknown as { __PICHAMBER_PLATFORM__?: string }).__PICHAMBER_PLATFORM__;
  return typeof platform === 'string' ? platform : null;
};

export const hasDesktopInvoke = (): boolean => {
  return typeof getDesktopBridge()?.invoke === 'function';
};

export const canUseElectronDesktopIPC = (): boolean => isElectronShell() && hasDesktopInvoke();

export const invokeDesktop = async <T = unknown>(command: string, args?: Record<string, unknown>): Promise<T | null> => {
  const bridge = getDesktopBridge();
  if (typeof bridge?.invoke !== 'function') return null;
  return bridge.invoke(command, args ?? {}) as Promise<T>;
};

const parseUrl = (raw: string): URL | null => {
  try {
    return new URL(raw.trim());
  } catch {
    return null;
  }
};

const isLoopbackHost = (host: string): boolean => (
  ['localhost', '127.0.0.1', '::1'].includes(host.replace(/^\[|\]$/g, '').toLowerCase())
);

const reachesSameServer = (left: URL, right: URL): boolean => {
  if (left.origin === right.origin) return true;
  const port = (url: URL) => url.port || (url.protocol === 'https:' ? '443' : '80');
  return left.protocol === right.protocol
    && port(left) === port(right)
    && isLoopbackHost(left.hostname)
    && isLoopbackHost(right.hostname);
};

export const isDesktopShell = isElectronShell;

export const isDesktopLocalOriginActive = (): boolean => {
  if (!isDesktopShell()) return false;
  if (getRuntimeKey() === 'local') return true;

  const localUrl = parseUrl(window.__PICHAMBER_LOCAL_ORIGIN__ ?? '');
  const runtimeApiUrl = parseUrl(getRuntimeApiBaseUrl());
  const currentUrl = parseUrl(window.location.origin);
  if (!localUrl) return Boolean(currentUrl && isLoopbackHost(currentUrl.hostname));
  if (!runtimeApiUrl && window.__PICHAMBER_DESKTOP_BOOT_OUTCOME__?.target === 'local') return true;
  const activeUrl = runtimeApiUrl ?? currentUrl;
  return Boolean(activeUrl && reachesSameServer(localUrl, activeUrl));
};

export const isWebRuntime = (): boolean => getRegisteredRuntimeAPIs()?.runtime?.platform !== 'desktop';

export const isBrowserClientRuntime = (
  platform: RuntimeAPIs['runtime']['platform'],
  desktopShell = isDesktopShell(),
): boolean => platform === 'web' && !desktopShell;
