import React from 'react';

import { Icon } from '@/components/icon/Icon';
import { Button } from '@/components/ui/button';
import { AddServerDialog } from '@/components/servers/AddServerDialog';
import { ServerList } from '@/components/servers/ServerList';
import { exportMobileErrorLog } from '@/lib/mobile-error-log';

import type { MobileSavedConnection, UseMobileConnection } from './mobile/mobileConnectionTypes';
import { useMobileServers } from './mobile/useMobileServers';
import { connectionDisplayUrl } from './mobileConnections';
import { mobileConnectionInputClass, mobileInputKeyboardProps } from './mobileConnectionUi';
import { useNativeAndroidBackButton } from './mobileNativeChrome';
import { MobilePasswordForm } from './MobilePasswordForm';
import { parseConnectionPayload } from './mobileQrScan';
import { useMobileQrConnect } from './useMobileQrConnect';

const EXPORT_RESULTS = {
  copied: 'Diagnostics copied to the clipboard.',
  downloaded: 'Diagnostics downloaded.',
  shared: 'Diagnostics ready to share.',
};

const DiagnosticsExport: React.FC = () => {
  const [isExporting, setIsExporting] = React.useState(false);
  const [message, setMessage] = React.useState<string | null>(null);
  const exportDiagnostics = async () => {
    setMessage(null);
    setIsExporting(true);
    try {
      setMessage(EXPORT_RESULTS[await exportMobileErrorLog()]);
    } catch {
      setMessage('Diagnostics export was cancelled or unavailable.');
    } finally {
      setIsExporting(false);
    }
  };
  return (
    <div className="space-y-2">
      <Button
        type="button"
        variant="outline"
        size="lg"
        className="h-12 w-full"
        onClick={() => void exportDiagnostics()}
        disabled={isExporting}
      >
        <Icon name="download" className="size-[18px]" />
        {isExporting ? 'Preparing diagnostics…' : 'Export diagnostics'}
      </Button>
      {message ? <p className="px-1 text-center typography-small text-muted-foreground">{message}</p> : null}
    </div>
  );
};

const EditServerForm: React.FC<{
  conn: UseMobileConnection;
  connection: MobileSavedConnection;
  onClose: () => void;
}> = ({ conn, connection, onClose }) => {
  const [url, setUrl] = React.useState(() => connectionDisplayUrl(connection));
  const [label, setLabel] = React.useState(connection.label);
  const [clientToken, setClientToken] = React.useState(connection.clientToken ?? '');
  const save = async (event: React.FormEvent) => {
    event.preventDefault();
    if (await conn.saveConnection({ id: connection.id, url, label, clientToken })) onClose();
  };
  return (
    <form className="space-y-3" onSubmit={(event) => void save(event)}>
      <div className="flex h-8 items-center justify-between gap-3 px-1">
        <h3 className="typography-ui-label text-foreground">{"Edit server"}</h3>
        <Button type="button" variant="ghost" size="xs" onClick={onClose}>
          {"Cancel"}
        </Button>
      </div>
      <label className="block space-y-1.5">
        <span className="block px-1 typography-ui-label text-foreground">{"Server URL"}</span>
        <input
          {...mobileInputKeyboardProps}
          value={url}
          onChange={(event) => setUrl(event.target.value)}
          placeholder={"http://192.168.1.74:2606"}
          type="url"
          inputMode="url"
          autoCapitalize="none"
          className={mobileConnectionInputClass}
        />
      </label>
      <label className="block space-y-1.5">
        <span className="block px-1 typography-ui-label text-foreground">{"Name"}</span>
        <input
          value={label}
          onChange={(event) => setLabel(event.target.value)}
          placeholder={"Optional display name"}
          autoComplete="off"
          autoCapitalize="words"
          autoCorrect="off"
          spellCheck={false}
          className={mobileConnectionInputClass}
        />
      </label>
      <label className="block space-y-1.5">
        <span className="block px-1 typography-ui-label text-foreground">{"Client token"}</span>
        <input
          {...mobileInputKeyboardProps}
          value={clientToken}
          onChange={(event) => setClientToken(event.target.value)}
          placeholder={"Paste access token"}
          autoCapitalize="none"
          className={mobileConnectionInputClass}
        />
        <p className="px-1 typography-micro text-muted-foreground">{"Only needed if your server requires a token instead of a password."}</p>
      </label>
      {conn.error ? <p className="px-1 typography-small text-[var(--status-error)]">{conn.error}</p> : null}
      <Button type="submit" size="lg" className="mt-1 h-12 w-full">
        {"Save server"}
      </Button>
    </form>
  );
};

type MobileServersManagerProps = {
  onConnect: () => void;
  onActiveConnectionDeleted: () => void;
  /**
   * `sheet` scrolls and pads itself and offers the diagnostics export; `page`
   * is drawn inside a Settings page, which already scrolls and pads.
   */
  layout?: 'sheet' | 'page';
};

/** The phone's saved servers, in the quick-access sheet and in Settings. */
export const MobileServersManager: React.FC<MobileServersManagerProps> = ({
  onConnect,
  onActiveConnectionDeleted,
  layout = 'sheet',
}) => {
  const { conn, items, connectingId, connectServer, removeServer } = useMobileServers({ onConnected: onConnect, onActiveConnectionDeleted });
  const { connections, isBusy, error, pendingConnection, setError } = conn;
  const [editingId, setEditingId] = React.useState<string | null>(null);
  const editing = connections.find(({ id }) => id === editingId);
  const [addOpen, setAddOpen] = React.useState(false);
  // The dialog's first step has no place for an error, so it closes to show one.
  const qr = useMobileQrConnect(conn, { onFailed: () => setAddOpen(false) });

  // A server that wants a password is unlocked in place of the list.
  React.useEffect(() => {
    if (pendingConnection) setAddOpen(false);
  }, [pendingConnection]);

  const showEdit = (id: string | null) => {
    setEditingId(id);
    setError(null);
  };
  const showAdd = (open: boolean) => {
    setAddOpen(open);
    setError(null);
  };

  const importLink = (link: string) => {
    const payload = parseConnectionPayload(link);
    if (!payload) setError('Invalid PiChamber connection link.');
    else if ('pairing' in payload) void conn.redeemPairingConnection(payload.pairing);
    else void conn.connect({ url: payload.url });
  };

  useNativeAndroidBackButton(() => {
    if (addOpen) showAdd(false);
    else if (editing) showEdit(null);
    else if (pendingConnection) conn.cancelPassword();
    else return false;
    return true;
  });

  const inPage = layout === 'page';
  const frameClass = inPage ? undefined : 'flex h-full flex-col overflow-hidden';
  const scrollClass = inPage ? undefined : 'flex-1 overflow-y-auto px-5 py-4';

  if (pendingConnection) {
    return (
      <div className={frameClass}>
        <div className={scrollClass}>
          <MobilePasswordForm conn={conn} pendingConnection={pendingConnection} />
        </div>
      </div>
    );
  }

  return (
    <>
    {qr.overlay}
    <div className={frameClass}>
      <div className={scrollClass}>
        <div className={inPage ? 'space-y-4' : 'space-y-6'}>
          <ServerList
            items={items}
            layout="touch"
            switchLabel="Connect"
            pendingId={connectingId}
            actionsDisabled={isBusy}
            onSwitch={(item) => void connectServer(item.id)}
            onEdit={(item) => showEdit(item.id)}
            onRemove={(item) => void removeServer(item.id)}
            emptyMessage="No saved servers yet."
          />
          {error && !addOpen && !editing ? (
            <p className="px-1 text-center typography-small text-[var(--status-error)]" role="alert">{error}</p>
          ) : null}

          {inPage ? null : <DiagnosticsExport />}

          {editing ? (
            <EditServerForm key={editing.id} conn={conn} connection={editing} onClose={() => showEdit(null)} />
          ) : (
            <Button type="button" size="lg" className="h-12 w-full" onClick={() => showAdd(true)} disabled={isBusy}>
              <Icon name="add" className="size-[18px]" />
              {'Add server'}
            </Button>
          )}
        </div>
      </div>
    </div>
    <AddServerDialog
      open={addOpen}
      onOpenChange={showAdd}
      canScanQr={qr.isSupported}
      onScanQr={() => void qr.scan()}
      onImportLink={importLink}
      importSaving={isBusy}
      importError={error}
      // The extra headers are for the desktop app only.
      onAddManual={({ url, label, token }) => void conn.connect({ url, label, clientToken: token })}
      manualSaving={isBusy}
      manualError={error}
    />
    </>
  );
};
