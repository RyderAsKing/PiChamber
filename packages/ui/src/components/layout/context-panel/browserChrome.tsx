import React from 'react';

import { Icon } from '@/components/icon/Icon';
import type { IconName } from '@/components/icon/icons';
import { Button } from '@/components/ui/button';
import { PiChamberLogo } from '@/components/ui/PiChamberLogo';
import type { PreviewElementMetadata } from '@/lib/preview/screenshot-capture';
import { openExternalUrl } from '@/lib/url';

/** An icon button of a page's bar. `pressed` marks one that turns something on. */
export const BarButton: React.FC<{
  icon: IconName;
  label: string;
  onClick: () => void;
  disabled?: boolean;
  pressed?: boolean;
  children?: React.ReactNode;
}> = ({ icon, label, onClick, disabled, pressed, children }) => (
  <Button
    type="button"
    variant={pressed ? 'secondary' : 'ghost'}
    size="sm"
    className={children ? 'h-7 gap-1 px-2' : 'h-7 w-7 p-0'}
    disabled={disabled}
    aria-pressed={pressed}
    onClick={onClick}
    title={label}
    aria-label={label}
  >
    <Icon name={icon} className="h-3.5 w-3.5" />
    {children}
  </Button>
);

export const ExternalButton: React.FC<{ url: string }> = ({ url }) => (
  <BarButton icon="external-link" label="Open in system browser" disabled={!url} onClick={() => void openExternalUrl(url)} />
);

export const InspectButton: React.FC<{ inspecting: boolean; onClick: () => void; disabled?: boolean }> = ({ inspecting, onClick, disabled }) => (
  <BarButton icon="cursor" label="Inspect preview element" pressed={inspecting} disabled={disabled} onClick={onClick} />
);

export const PageBar: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <div className="flex items-center gap-1 border-b border-border bg-[var(--surface-background)] px-2 py-1">{children}</div>
);

export const AddressField: React.FC<{
  value: string;
  onChange: (value: string) => void;
  onSubmit: () => void;
  onEditingChange?: (editing: boolean) => void;
}> = ({ value, onChange, onSubmit, onEditingChange }) => (
  <form className="min-w-0 flex-1" onSubmit={(event) => { event.preventDefault(); onSubmit(); }}>
    <input
      value={value}
      onChange={(event) => onChange(event.target.value)}
      onFocus={(event) => { onEditingChange?.(true); event.currentTarget.select(); }}
      onBlur={() => onEditingChange?.(false)}
      placeholder="Enter an address"
      className="h-7 w-full rounded-md border border-border/50 bg-[var(--surface-elevated)] px-2 typography-micro text-foreground outline-none focus:border-[var(--interactive-focus-ring)]"
      aria-label="Browser address"
    />
  </form>
);

/** The outline and name of the element under the pointer in inspect mode. */
export const HoverOutline: React.FC<{ target: PreviewElementMetadata; scale?: number }> = ({ target: { bounds, tag, text }, scale = 1 }) => (
  <div
    className="pointer-events-none absolute rounded-sm border-2 border-[var(--interactive-focus-ring)] bg-[var(--interactive-focus-ring)]/35"
    style={{ left: bounds.x * scale, top: bounds.y * scale, width: bounds.width * scale, height: bounds.height * scale }}
  >
    <div className="absolute -top-6 left-0 max-w-64 truncate rounded bg-[var(--surface-elevated)] px-2 py-0.5 typography-micro text-foreground shadow">
      {tag}{text ? ` · ${text}` : ''}
    </div>
  </div>
);

/** What a browser tab without an address shows. */
export const BlankPage: React.FC<{ hint?: string; children?: React.ReactNode }> = ({ hint, children }) => (
  <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center-safe gap-6 overflow-y-auto bg-background p-6 text-center">
    <PiChamberLogo width={140} height={140} className="opacity-20" />
    <span className="typography-ui-header text-muted-foreground">Web browser</span>
    {hint ? <span className="max-w-sm typography-micro text-muted-foreground [text-wrap:pretty]">{hint}</span> : null}
    {children}
  </div>
);

export const LoadingCover: React.FC = () => (
  <div className="absolute inset-0 flex items-center justify-center bg-background/70 typography-micro text-muted-foreground">
    Loading...
  </div>
);
