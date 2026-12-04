import { afterEach, describe, expect, test } from 'bun:test';
import { getPiSessionStore } from '@/apps/pi-session-store';
import { piClient } from '@/lib/pi/client';
import type { PiExtensionDialogResponseInput } from '@/lib/pi/protocol';
import type { LiveSessionRecord } from '@/sync/pi-session-catalog';
import { choiceAnswer, respondToExtensionDialog } from './extensionDialogRespond';

const seedCatalogRow = (id: string, directory: string): void => {
  const row: LiveSessionRecord = {
    id,
    directory,
    parentId: null,
    title: 'Session',
    archived: false,
    createdAt: 1,
    updatedAt: 2,
    lifecycle: 'busy',
    hydrated: false,
    pendingInput: null,
  };
  (getPiSessionStore().getState().catalog.byId as Map<string, LiveSessionRecord>).set(id, row);
};

const original = piClient.respondToExtensionDialog;

const captureRequests = (): PiExtensionDialogResponseInput[] => {
  const sent: PiExtensionDialogResponseInput[] = [];
  piClient.respondToExtensionDialog = async (input) => {
    sent.push(input);
  };
  return sent;
};

describe('respondToExtensionDialog', () => {
  afterEach(() => {
    piClient.respondToExtensionDialog = original;
    (getPiSessionStore().getState().catalog.byId as Map<string, LiveSessionRecord>).delete('s-answer');
  });

  test('sends the session and its folder, so the server answers in the daemon running it', async () => {
    seedCatalogRow('s-answer', '/repo/sandboxed');
    const sent = captureRequests();
    await respondToExtensionDialog('s-answer', 'r-1', choiceAnswer('b', ' looks best '));
    expect(sent).toEqual([{ requestId: 'r-1', sessionId: 's-answer', directory: '/repo/sandboxed', value: 'b', note: 'looks best' }]);
  });

  test('sends the session alone when its folder is unknown', async () => {
    const sent = captureRequests();
    await respondToExtensionDialog('s-unknown', 'r-2', { cancelled: true });
    expect(sent).toEqual([{ requestId: 'r-2', sessionId: 's-unknown', cancelled: true }]);
  });
});
