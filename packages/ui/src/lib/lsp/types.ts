/** A language server as the PiChamber server exposes it to the editor. */
export type LspServerInfo = {
  id: string;
  name: string;
  command: string;
  args: string[];
  /** File extension (without dot) to LSP language id. */
  extensions: Record<string, string>;
  enabled: boolean;
  installed: boolean;
  /** Project sandbox policy forbids spawning this server here. */
  blocked?: boolean;
  blockedReason?: string;
  /** Passed to the language server in the LSP initialize request. */
  initializationOptions?: Record<string, unknown>;
};

export type LspServersResponse = {
  directory: string;
  trusted: boolean;
  servers: LspServerInfo[];
};

/** Settings-facing server entry (environment values are never returned). */
export type LspConfigServer = Omit<LspServerInfo, 'installed' | 'blocked' | 'blockedReason'> & {
  envKeys: string[];
  initializationOptions?: Record<string, unknown>;
};

export type LspConfig = {
  servers: LspConfigServer[];
  trustedDirectories: string[];
};
