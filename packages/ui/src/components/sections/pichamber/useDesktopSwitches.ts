import React from 'react';

export interface DesktopSwitchStatus {
  supported: boolean;
  enabled: boolean;
  /** False when it is on but not doing its work. */
  active?: boolean;
}

export interface DesktopSwitchOption {
  settingsItem: string;
  label: string;
  ariaLabel?: string;
  info: string;
  read: () => Promise<DesktopSwitchStatus | null>;
  write: (enabled: boolean) => Promise<DesktopSwitchStatus | null>;
  /** Shown while it is on but not active. */
  inactive?: string;
}

/** What the desktop app says about each switch; null until all have answered. A switch it cannot offer is null. */
export const useDesktopSwitches = (options: readonly DesktopSwitchOption[], active: boolean) => {
  const [statuses, setStatuses] = React.useState<Array<DesktopSwitchStatus | null> | null>(null);
  React.useEffect(() => {
    if (!active) return;
    let current = true;
    void Promise.all(options.map(({ read }) => read())).then((answers) => {
      if (current) setStatuses(answers.map((status) => (status?.supported ? status : null)));
    });
    return () => { current = false; };
  }, [options, active]);
  return statuses;
};
