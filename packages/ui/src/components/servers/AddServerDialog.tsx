import * as React from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Icon } from '@/components/icon/Icon';
import { WorkingMark } from '@/components/ui/WorkingMark';
import { createHeaderDraft, type HeaderDraft } from './serverHeaderDrafts';

export type AddServerManualInput = {
  label: string;
  url: string;
  token: string;
  headers: HeaderDraft[];
};

type AddServerDialogProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Offers "Scan QR code": only phones can. */
  canScanQr: boolean;
  onScanQr?: () => void;
  onImportLink: (link: string) => void;
  importSaving: boolean;
  importError: string | null;
  onAddManual: (input: AddServerManualInput) => void;
  manualSaving: boolean;
  manualError: string | null;
};

const STEP_DESCRIPTIONS = {
  menu: 'Import a pairing link from the other server, or add one by address.',
  link: 'Paste a pairing link from another PiChamber server.',
  manual: 'Add another PiChamber server by address. Use this when the server is already running and you have a connection token.',
};

const HeaderFields: React.FC<{
  headers: HeaderDraft[];
  onChange: (headers: HeaderDraft[]) => void;
  disabled: boolean;
}> = ({ headers, onChange, disabled }) => {
  const edit = (id: string, change: Partial<HeaderDraft>) =>
    onChange(headers.map((header) => (header.id === id ? { ...header, ...change } : header)));
  return (
    <div className="space-y-2">
      <p className="typography-ui-label font-medium text-foreground">
        {'Additional headers'}
        <span className="ml-1.5 font-normal text-muted-foreground">
          {'Optional HTTP headers for desktop API requests. Authorization is reserved for the connection token.'}
        </span>
      </p>
      {headers.map(({ id, name, value }) => (
        <div key={id} className="flex w-full gap-2">
          <Input
            className="h-8 font-mono text-xs"
            value={name}
            onChange={(event) => edit(id, { name: event.target.value })}
            placeholder={'Header name'}
            disabled={disabled}
          />
          <Input
            className="h-8 font-mono text-xs"
            value={value}
            onChange={(event) => edit(id, { value: event.target.value })}
            placeholder={'Header value'}
            type="password"
            disabled={disabled}
          />
          <button
            type="button"
            onClick={() => onChange(headers.filter((header) => header.id !== id))}
            className="flex h-8 w-8 flex-shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-[var(--status-error-background)] hover:text-[var(--status-error)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--interactive-focus-ring)]"
            aria-label={'Remove header'}
            disabled={disabled}
          >
            <Icon name="close" className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>
      ))}
      <Button
        type="button"
        variant="ghost"
        size="xs"
        className="!font-normal"
        onClick={() => onChange([...headers, createHeaderDraft()])}
        disabled={disabled}
      >
        <Icon name="add" className="h-3.5 w-3.5" aria-hidden="true" />
        {'Add header'}
      </Button>
    </div>
  );
};

const menuButtonProps = { type: 'button', className: 'w-full' } as const;
const footerButtonProps = { type: 'button', size: 'xs', className: '!font-normal' } as const;

/** Mounted while the dialog is open, so what was typed is gone when it closes. */
const AddServerSteps: React.FC<Omit<AddServerDialogProps, 'open'>> = ({
  onOpenChange,
  canScanQr,
  onScanQr,
  onImportLink,
  importSaving,
  importError,
  onAddManual,
  manualSaving,
  manualError,
}) => {
  const [step, setStep] = React.useState<keyof typeof STEP_DESCRIPTIONS>('menu');
  const [link, setLink] = React.useState('');
  const [label, setLabel] = React.useState('');
  const [url, setUrl] = React.useState('');
  const [token, setToken] = React.useState('');
  const [headers, setHeaders] = React.useState<HeaderDraft[]>([]);

  const saving = importSaving || manualSaving;
  const error = step === 'link' ? importError : manualError;

  const submit = (event: React.FormEvent) => {
    event.preventDefault();
    if (step === 'link') onImportLink(link);
    else onAddManual({ label, url, token, headers });
  };

  return (
    <>
      <DialogHeader>
        <DialogTitle>{'Add server'}</DialogTitle>
        <DialogDescription>{STEP_DESCRIPTIONS[step]}</DialogDescription>
      </DialogHeader>
      {step === 'menu' ? (
        <div className="space-y-2">
          <Button {...menuButtonProps} disabled={saving} onClick={() => setStep('link')}>
            {'Paste a pairing link'}
          </Button>
          {canScanQr ? (
            <Button {...menuButtonProps} variant="outline" disabled={saving} onClick={onScanQr}>
              {'Scan QR code'}
            </Button>
          ) : null}
          <Button {...menuButtonProps} variant="outline" disabled={saving} onClick={() => setStep('manual')}>
            {'Enter address manually'}
          </Button>
          <p className="px-1 typography-micro text-muted-foreground">
            {'Manual entry is advanced: the server must already be running and reachable.'}
          </p>
        </div>
      ) : (
        <form className="space-y-3" onSubmit={submit}>
          {step === 'link' ? (
            <Input
              className="h-8"
              value={link}
              onChange={(event) => setLink(event.target.value)}
              placeholder={'pichamber://connect?...'}
              disabled={saving}
              autoFocus
            />
          ) : (
            <>
              <Input
                className="h-8"
                value={label}
                onChange={(event) => setLabel(event.target.value)}
                placeholder={'Label (optional)'}
                disabled={saving}
              />
              <Input
                className="h-8"
                value={url}
                onChange={(event) => setUrl(event.target.value)}
                placeholder={'https://host:port'}
                disabled={saving}
                autoFocus
              />
              <div className="space-y-1">
                <Input
                  className="h-8"
                  value={token}
                  onChange={(event) => setToken(event.target.value)}
                  placeholder={'Connection token (optional for trusted local servers)'}
                  type="password"
                  disabled={saving}
                />
                <p className="px-1 typography-micro text-muted-foreground">
                  {'Connection tokens are saved on this device and used only when this app connects to that server.'}
                </p>
              </div>
              <HeaderFields headers={headers} onChange={setHeaders} disabled={saving} />
            </>
          )}
          {error ? (
            <p className="typography-meta text-[var(--status-error)]" role="alert">{error}</p>
          ) : null}
          <div className="flex justify-between gap-2">
            <Button {...footerButtonProps} variant="ghost" onClick={() => setStep('menu')} disabled={saving}>
              {'Back'}
            </Button>
            <div className="flex gap-2">
              <Button {...footerButtonProps} variant="outline" onClick={() => onOpenChange(false)} disabled={saving}>
                {'Cancel'}
              </Button>
              <Button {...footerButtonProps} type="submit" disabled={saving || !(step === 'link' ? link : url).trim()}>
                {step === 'link' && importSaving ? <WorkingMark size="sm" className="h-3.5 w-3.5" /> : null}
                {step === 'link' ? 'Import link' : 'Add server'}
              </Button>
            </div>
          </div>
        </form>
      )}
    </>
  );
};

/** One way in for a new server: a pairing link, a QR code on phones, or its address. */
export const AddServerDialog: React.FC<AddServerDialogProps> = ({ open, onOpenChange, ...steps }) => (
  <Dialog open={open} onOpenChange={onOpenChange}>
    <DialogContent className="sm:max-w-lg">
      <AddServerSteps onOpenChange={onOpenChange} {...steps} />
    </DialogContent>
  </Dialog>
);
