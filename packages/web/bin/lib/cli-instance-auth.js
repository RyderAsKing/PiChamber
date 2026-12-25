import { EXIT_CODE, TunnelCliError } from './cli-errors.js';
import { hasUiPasswordConfigured } from './cli-network.js';
import { getOrCreateJwtSecret } from '../../server/lib/ui-auth/jwt-secret.js';
import { CLI_TOKEN_ENV, createCliToken } from '../../server/lib/ui-auth/local-cli-auth.js';
import {
  UI_PASSWORD_VERIFIER_ENV,
  createUiPasswordVerifier,
  isUiPasswordVerifier,
} from '../../server/lib/ui-auth/ui-password-verifier.js';

// How a CLI-started server authenticates, and what its run file keeps.
//
// The run file never holds the UI password. It keeps:
// - `cliToken`: a per-instance token the server accepts only as a bearer
//   header on direct local requests (server/lib/ui-auth/local-cli-auth.js),
//   so status, stop, update, pair, and tunnel work without the password;
// - `uiPasswordVerifier`: a salted scrypt hash of the password, which restart
//   and update hand to the relaunched server so it keeps the same password
//   (server/lib/ui-auth/ui-password-verifier.js);
// - `hasUiPassword`.
//
// Run files from older versions hold `uiPassword` in plain text. They are
// still read (CLI login and one relaunch) and never written again.

const readBindingSecret = () => {
  try {
    return getOrCreateJwtSecret({ onCreated: () => {} });
  } catch {
    return null;
  }
};

// `uiPassword` is the plain-text password when the CLI has one; otherwise
// `uiPasswordVerifier` carries a relaunched instance's protection. Returns
// the values to store and the server environment changes.
function createInstanceAuth({ uiPassword, uiPasswordVerifier } = {}) {
  const cliToken = createCliToken();
  if (hasUiPasswordConfigured(uiPassword)) {
    return {
      cliToken,
      uiPasswordVerifier: createUiPasswordVerifier(uiPassword, { bindingSecret: readBindingSecret() }),
      env: { PICHAMBER_UI_PASSWORD: uiPassword, [CLI_TOKEN_ENV]: cliToken },
      unsetEnv: [UI_PASSWORD_VERIFIER_ENV],
    };
  }
  if (uiPasswordVerifier) {
    if (!isUiPasswordVerifier(uiPasswordVerifier)) {
      throw new TunnelCliError(
        'The stored UI password verifier is not valid. Start the server again with --ui-password.',
        EXIT_CODE.AUTH_CONFIG_ERROR,
      );
    }
    return {
      cliToken,
      uiPasswordVerifier,
      env: { [UI_PASSWORD_VERIFIER_ENV]: uiPasswordVerifier, [CLI_TOKEN_ENV]: cliToken },
      // An inherited plain-text password would win over the verifier.
      unsetEnv: ['PICHAMBER_UI_PASSWORD'],
    };
  }
  return {
    cliToken,
    uiPasswordVerifier: null,
    env: { [CLI_TOKEN_ENV]: cliToken },
    unsetEnv: [UI_PASSWORD_VERIFIER_ENV],
  };
}

function buildServerEnv(baseEnv, instanceAuth) {
  const env = { ...baseEnv };
  for (const key of instanceAuth.unsetEnv) delete env[key];
  return { ...env, ...instanceAuth.env };
}

// The UI auth a restart or update relaunches an instance with. An explicit
// `--ui-password` wins, then the stored verifier, then a legacy plain-text
// password, then PICHAMBER_UI_PASSWORD. An instance recorded as protected
// with none of these fails closed instead of coming back without a password.
function resolveRelaunchUiAuth(storedOptions = {}, options = {}, { port } = {}) {
  if (options.explicitUiPassword === true) {
    // A generated password would have nowhere to show, and none would leave the server open.
    if (!hasUiPasswordConfigured(options.uiPassword)) {
      throw new TunnelCliError('--ui-password needs a value here.', EXIT_CODE.USAGE_ERROR);
    }
    return { uiPassword: options.uiPassword };
  }
  if (isUiPasswordVerifier(storedOptions?.uiPasswordVerifier)) {
    return { uiPasswordVerifier: storedOptions.uiPasswordVerifier };
  }
  if (hasUiPasswordConfigured(storedOptions?.uiPassword)) {
    return { uiPassword: storedOptions.uiPassword };
  }
  if (hasUiPasswordConfigured(options.uiPassword)) {
    return { uiPassword: options.uiPassword };
  }
  if (storedOptions?.hasUiPassword === true) {
    const label = Number.isFinite(port) ? `Port ${port}` : 'This instance';
    throw new TunnelCliError(
      `${label} is password-protected, but its run file has no stored password verifier. `
        + 'Pass --ui-password or set PICHAMBER_UI_PASSWORD to relaunch it with a password.',
      EXIT_CODE.AUTH_CONFIG_ERROR,
    );
  }
  return {};
}

function hasRelaunchUiAuth(relaunchUiAuth) {
  return hasUiPasswordConfigured(relaunchUiAuth?.uiPassword) || isUiPasswordVerifier(relaunchUiAuth?.uiPasswordVerifier);
}

// The CLI login a run file offers: the local token, or a legacy password.
function readStoredCliAuth(storedOptions) {
  return {
    cliToken: typeof storedOptions?.cliToken === 'string' && storedOptions.cliToken ? storedOptions.cliToken : null,
    legacyUiPassword: hasUiPasswordConfigured(storedOptions?.uiPassword) ? storedOptions.uiPassword : null,
  };
}

export {
  buildServerEnv,
  createInstanceAuth,
  hasRelaunchUiAuth,
  readStoredCliAuth,
  resolveRelaunchUiAuth,
};
