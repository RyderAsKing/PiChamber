import type { IconName } from '@/components/icon/icons';

/** What `/api/version` says about the machine a server runs on. */
export type ServerPlatformMetadata = {
  deploymentKind?: unknown;
  serverPlatform?: unknown;
  serverDistribution?: unknown;
};

export type ServerPlatform = { name: string; icon: IconName; color?: string };

const PLATFORMS: Record<string, ServerPlatform> = {
  docker: { name: 'Docker', icon: 'docker', color: '#2496ED' },
  win32: { name: 'Windows', icon: 'windows', color: '#0078D4' },
  darwin: { name: 'macOS', icon: 'apple' },
  linux: { name: 'Linux', icon: 'terminal-box' },
  'linux/ubuntu': { name: 'Ubuntu', icon: 'ubuntu-fill', color: '#E95420' },
  'linux/arch': { name: 'Arch Linux', icon: 'arch-linux', color: '#1793D1' },
  'linux/nixos': { name: 'NixOS', icon: 'nixos', color: '#5277C3' },
  'linux/fedora': { name: 'Fedora', icon: 'fedora', color: '#51A2DA' },
  'linux/debian': { name: 'Debian', icon: 'debian', color: '#A81D33' },
  'linux/centos': { name: 'CentOS', icon: 'centos-fill', color: '#932279' },
};

export const describeServerPlatform = (metadata: ServerPlatformMetadata | null): ServerPlatform => {
  const platform = metadata?.deploymentKind === 'docker' ? 'docker' : String(metadata?.serverPlatform);
  return PLATFORMS[`${platform}/${metadata?.serverDistribution}`]
    ?? PLATFORMS[platform]
    ?? { name: 'Server', icon: 'server' };
};
