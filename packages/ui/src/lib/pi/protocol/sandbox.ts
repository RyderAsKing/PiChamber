/**
 * Project sandboxes (`/api/pi/sandbox/*`). Host-local: the setting lives in
 * this server's runtime state and never travels with portable settings.
 */

export type PiSandboxMode = 'off' | 'nono';
/** A project's own choice: `default` follows the server's sandbox default. */
export type PiProjectSandboxChoice = 'default' | PiSandboxMode;

/** Something a sandbox cannot enforce on the server machine.
 *  `UNIX_SOCKETS`: Unix sockets are not mediated (nono on WSL2).
 *  `PROXY_PORT`: the proxy's port is open to every host (nono on WSL2). */
export type PiSandboxLimit = string;

/** The server's sandbox default (`GET`/`PUT /api/pi/sandbox/defaults`):
 *  whether projects that follow it are sandboxed, and hosts every sandboxed
 *  project may reach on top of its own. `invalid` means the stored default
 *  is unreadable, so projects that follow it fail closed. `acceptedLimits`
 *  are the host limits the owner accepted. */
export interface PiSandboxDefaults {
  mode: PiSandboxMode;
  allowHosts: string[];
  /** Host limits the owner accepted; absent from older servers. */
  acceptedLimits?: PiSandboxLimit[];
  invalid?: boolean;
}

/** Body of `PUT /api/pi/sandbox/defaults`: at least one field; an omitted
 *  field keeps the stored value, so a stale page cannot overwrite it. */
export interface PiSandboxDefaultsUpdate {
  mode?: PiSandboxMode;
  allowHosts?: string[];
  acceptedLimits?: PiSandboxLimit[];
}

/** A sandbox launcher on this server. Unavailable launchers carry a reason
 *  code (`NOT_INSTALLED`, `NO_LANDLOCK`, `TOO_OLD`, `VERSION_UNKNOWN`,
 *  `SETUP_CHECK_FAILED`, `UNSUPPORTED_PLATFORM`, `WSL_KERNEL_TOO_OLD`). An
 *  available one may name `limits` it cannot enforce on this host; sandboxed
 *  projects run only once the owner accepted all of them (`limitsAccepted`). */
export interface PiSandboxLauncherStatus {
  id: string;
  available: boolean;
  version?: string;
  reason?: string;
  limits?: PiSandboxLimit[];
  limitsAccepted?: boolean;
}

/** `GET /api/pi/sandbox` and `POST /api/pi/sandbox/recheck`. */
export interface PiSandboxStatusResponse {
  launchers: PiSandboxLauncherStatus[];
}

export interface PiSandboxExtraFolder {
  path: string;
  access: 'read' | 'readWrite';
}

/** What a client sends to `PUT /api/pi/sandbox/projects/:projectId`. */
export interface PiProjectSandboxSetting {
  mode: PiProjectSandboxChoice;
  allowHosts?: string[];
  allowLocalPorts?: number[];
  extraFolders?: PiSandboxExtraFolder[];
}

/** A change to a project's sandbox setting: the fields that changed. The
 *  server keeps its stored value for every field left out, so a copy that
 *  went stale on this device cannot undo what another device saved. */
export type PiProjectSandboxUpdate = Partial<PiProjectSandboxSetting>;

/** One project's sandbox setting and whether it can run now. `off` means no
 *  sandbox; `unavailable` means its Pi requests fail closed with
 *  `SANDBOX_UNAVAILABLE` and the same reason. */
export interface PiProjectSandboxState {
  projectId: string;
  /** What the project runs with now, after the default is applied. */
  mode: PiSandboxMode;
  launcher?: string;
  availability: { state: 'off' | 'available' | 'unavailable'; reason?: string };
  /** The project's own choice. Older servers omit it (read as its `mode`). */
  choice?: PiProjectSandboxChoice;
  /** The project's own hosts; the default's hosts apply on top. */
  allowHosts: string[];
  allowLocalPorts: number[];
  extraFolders: PiSandboxExtraFolder[];
}

export interface PiProjectSandboxListResponse {
  projects: PiProjectSandboxState[];
}

/** The launcher profile sandboxes run under on this server
 *  (`/api/pi/sandbox/profile`): PiChamber's built-in one, or the owner's
 *  custom copy while that file exists. Paths are on the server machine.
 *  `unreadable` means the custom file is there but cannot be read, so no
 *  sandbox starts until it is fixed or reset. */
export interface PiSandboxProfile {
  launcher: string;
  custom: boolean;
  /** The file in use. */
  path: string;
  builtInPath: string;
  customPath: string | null;
  /** The text of the file in use. */
  content: string;
  unreadable?: boolean;
}
