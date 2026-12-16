import { CLI_TOKEN_ENV } from './local-cli-auth.js';
import { UI_PASSWORD_VERIFIER_ENV, normalizeUiPassword, parseUiPasswordVerifier } from './ui-password-verifier.js';

// Resolves the UI auth inputs a server starts with. Options win over the
// environment. The CLI token and the verifier are removed from `env` once
// read, so terminals and other children of the server never inherit them.
//
// A verifier that is set but unusable throws: the instance it came from was
// password-protected, and starting it without UI auth would expose it.
export const resolveUiAuthStartupCredentials = (options = {}, env = process.env) => {
  const password = typeof options.uiPassword === 'string' ? options.uiPassword : (env.PICHAMBER_UI_PASSWORD || null);
  const rawVerifier = typeof options.uiPasswordVerifier === 'string' ? options.uiPasswordVerifier : (env[UI_PASSWORD_VERIFIER_ENV] || null);
  const cliToken = typeof options.cliToken === 'string' ? options.cliToken : (env[CLI_TOKEN_ENV] || null);
  delete env[UI_PASSWORD_VERIFIER_ENV];
  delete env[CLI_TOKEN_ENV];

  const hasPassword = normalizeUiPassword(password).length > 0;
  let passwordVerifier = null;
  if (!hasPassword && typeof rawVerifier === 'string' && rawVerifier.trim()) {
    if (!parseUiPasswordVerifier(rawVerifier)) {
      throw new Error(`${UI_PASSWORD_VERIFIER_ENV} is not a valid UI password verifier; refusing to start without UI authentication. Start the server with --ui-password instead.`);
    }
    passwordVerifier = rawVerifier.trim();
  }

  return {
    password,
    passwordVerifier,
    cliToken,
    uiAuthConfigured: hasPassword || passwordVerifier !== null,
  };
};
