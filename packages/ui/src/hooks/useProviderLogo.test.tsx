import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import React from 'react';
import { holdWaitsFrom, pass } from '@/test-kit/clock';
import { mount, setGlobal, settle } from '@/test-kit/page';
import { switchRuntimeEndpoint } from '@/lib/runtime-switch';
import { resetSystemInfoCache } from '@/lib/system-info';
import { useConfigStore } from '@/stores/useConfigStore';
import { ProviderLogo } from '@/components/ui/ProviderLogo';
import { ModelDetails } from '@/components/model-picker/ModelDetails';
import { setLocalProviderLogoForTests } from './useProviderLogo';

holdWaitsFrom(100);
switchRuntimeEndpoint({ apiBaseUrl: 'https://pi.test', runtimeKey: 'logo-init' });

let systemInfoState: 'online' | 'offline' | 'down' = 'online';
let modelsDevState: 'ok' | 'down' = 'ok';
let systemInfoCalls = 0;
let runtimeCounter = 0;

setGlobal('fetch', async (input: string | URL) => {
  const url = new URL(String(input), 'https://pi.test');
  if (url.pathname === '/api/system/info') {
    systemInfoCalls += 1;
    if (systemInfoState === 'down') return new Response(null, { status: 503 });
    return Response.json({ pichamberVersion: '1.1.4', offlineMode: systemInfoState === 'offline' });
  }
  if (url.hostname === 'models.dev' && url.pathname === '/api.json') {
    if (modelsDevState === 'down') return new Response(null, { status: 503 });
    return Response.json({
      groq: { id: 'groq', models: { 'llama-3.3-70b': { id: 'llama-3.3-70b', name: 'Llama 3.3 70B' } } },
    });
  }
  return Response.json({});
});

beforeEach(() => {
  systemInfoState = 'online';
  modelsDevState = 'ok';
  systemInfoCalls = 0;
  setLocalProviderLogoForTests('anthropic', '/assets/provider-logos/anthropic.svg');
  useConfigStore.getState().invalidateModelMetadataCache();
  resetSystemInfoCache();
  switchRuntimeEndpoint({ apiBaseUrl: 'https://pi.test', runtimeKey: `logo-${(runtimeCounter += 1)}` });
});

afterEach(async () => {
  setLocalProviderLogoForTests('anthropic', null);
  await pass(10_000);
});

describe('ProviderLogo & useProviderLogo offline behavior', () => {
  test('bundled logos render immediately offline without contacting /api/system/info or models.dev', async () => {
    systemInfoState = 'offline';
    const page = await mount(<ProviderLogo providerId="anthropic" className="size-3.5 shrink-0" />);
    await settle();

    const img = page.select('img[data-provider-logo="image"]')[0];
    expect(img).toBeDefined();
    expect(img?.getAttribute('src')).not.toContain('models.dev');
    expect(systemInfoCalls).toBe(0);
    await page.unmount();
  });

  test('unbundled providers suppress remote models.dev logos in offline mode and render distinct tinted marks', async () => {
    systemInfoState = 'offline';
    const page = await mount(
      <div>
        <ProviderLogo providerId="groq" className="size-3.5 shrink-0" />
        <ProviderLogo providerId="mistral" className="size-3.5 shrink-0" />
        <ProviderLogo providerId="meta" className="size-3.5 shrink-0" />
      </div>,
    );
    await settle();

    expect(page.select('img')).toHaveLength(0);
    const marks = page.select('[data-provider-logo="mark"]');
    expect(marks).toHaveLength(3);
    expect(marks.map((el) => el.getAttribute('data-provider-mark'))).toEqual(['G', 'M', 'M']);
    // Providers sharing an initial still get theme-token colors derived from their full IDs.
    const mistralStyle = (marks[1] as unknown as HTMLElement | undefined)?.style;
    const metaStyle = (marks[2] as unknown as HTMLElement | undefined)?.style;
    expect(mistralStyle?.color).toBeTruthy();
    expect(metaStyle?.color).toBeTruthy();
    expect(mistralStyle?.color).not.toBe(metaStyle?.color);
    // Purely visual ::before glyph keeps textContent clean for pickers/screen readers.
    expect(page.text()).toBe('');
    await page.unmount();
  });

  test('switches cleanly from offline fallback mark to remote models.dev logo when moving to an online runtime', async () => {
    systemInfoState = 'offline';
    const page = await mount(<ProviderLogo providerId="groq" className="size-3.5 shrink-0" />);
    await settle();
    expect(page.select('img')).toHaveLength(0);
    expect(page.select('[data-provider-logo="mark"]')).toHaveLength(1);

    systemInfoState = 'online';
    await settle(() => switchRuntimeEndpoint({ apiBaseUrl: 'https://pi.test', runtimeKey: `logo-online-${(runtimeCounter += 1)}` }));

    const img = page.select('img[data-provider-logo="image"]')[0];
    expect(img?.getAttribute('src')).toBe('https://models.dev/logos/groq.svg');

    // A 404/broken remote logo still falls back cleanly to the tinted initial mark.
    await page.fire(img!, 'error');
    await settle();
    expect(page.select('img')).toHaveLength(0);
    expect(page.select('[data-provider-logo="mark"]')[0]?.getAttribute('data-provider-mark')).toBe('G');
    await page.unmount();
  });

  test('fails closed when /api/system/info fails and recovers when online runtime answers later', async () => {
    systemInfoState = 'down';
    const page = await mount(<ProviderLogo providerId="groq" className="size-3.5 shrink-0" />);
    await settle();
    expect(page.select('img')).toHaveLength(0);
    expect(page.select('[data-provider-logo="mark"]')).toHaveLength(1);

    systemInfoState = 'online';
    await pass(5_000);
    await page.unmount();

    const recovered = await mount(<ProviderLogo providerId="groq" className="size-3.5 shrink-0" />);
    await settle();
    expect(recovered.select('img[data-provider-logo="image"]')[0]?.getAttribute('src')).toBe('https://models.dev/logos/groq.svg');
    await recovered.unmount();
  });

  test('does not request models.dev logos for unknown custom or local provider IDs even when online', async () => {
    systemInfoState = 'online';
    const page = await mount(
      <div>
        <ProviderLogo providerId="groq" className="size-3.5 shrink-0" />
        <ProviderLogo providerId="demo" className="size-3.5 shrink-0" />
        <ProviderLogo providerId="internal-vllm" className="size-3.5 shrink-0" />
      </div>,
    );
    await settle();

    const imgs = page.select('img[data-provider-logo="image"]');
    expect(imgs).toHaveLength(1);
    expect(imgs[0]?.getAttribute('src')).toBe('https://models.dev/logos/groq.svg');

    const marks = page.select('[data-provider-logo="mark"]');
    expect(marks).toHaveLength(2);
    expect(marks.map((el) => el.getAttribute('data-provider-mark'))).toEqual(['D', 'I']);
    await page.unmount();

    // When models.dev metadata fails to load, stay fail-closed on fallback marks.
    modelsDevState = 'down';
    useConfigStore.getState().invalidateModelMetadataCache();
    const downPage = await mount(<ProviderLogo providerId="groq" className="size-3.5 shrink-0" />);
    await settle();
    expect(downPage.select('img')).toHaveLength(0);
    expect(downPage.select('[data-provider-logo="mark"]')[0]?.getAttribute('data-provider-mark')).toBe('G');
    await downPage.unmount();
  });

  test('ModelDetails omits the empty facts list when models.dev metadata is absent', async () => {
    const emptyPage = await mount(<ModelDetails name="Local Model" providerName="Custom" metadata={{ id: 'local', providerId: 'custom' }} />);
    expect(emptyPage.select('dl')).toHaveLength(0);
    await emptyPage.unmount();

    const withContext = await mount(
      <ModelDetails name="Local Model" providerName="Custom" metadata={{ id: 'local', providerId: 'custom', limit: { context: 32_000 } }} />,
    );
    expect(withContext.select('dl')).toHaveLength(1);
    expect(withContext.text()).toContain('32K');
    await withContext.unmount();
  });
});
