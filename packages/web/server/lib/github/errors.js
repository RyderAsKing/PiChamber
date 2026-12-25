/** GitHub error taxonomy (§5.1). See DOCUMENTATION.md for kinds and HTTP mapping. */

/** Why GitHub cannot be used, with the HTTP status and what it means. */
const UNAVAILABLE = {
  'gh-missing': [503, 'GitHub CLI (gh) is not installed on the machine running PiChamber.'],
  'gh-outdated': [503, 'GitHub CLI (gh) is too old. Update gh and try again.'],
  'gh-unauthenticated': [503, 'GitHub CLI is not signed in. Run `gh auth login` on the machine running PiChamber, then check again.'],
  'not-github': [404, 'This repository does not use a github.com remote.'],
  'no-repository': [404, 'This directory is not inside a git repository.'],
  'no-access': [404, 'The signed-in GitHub account cannot access this repository.'],
  'scope-missing': [403, 'The GitHub token is missing a required scope.'],
};

/** `body` is what clients get besides the kind; `status` the HTTP status. */
class GitHubIntegrationError extends Error {
  constructor(kind, status, message, body) {
    super(message);
    this.name = 'GitHubIntegrationError';
    this.kind = kind;
    this.status = status;
    this.body = { kind, ...body };
  }
}

export const unavailable = (reason, { scopes, host } = {}) => {
  const [status, message] = UNAVAILABLE[reason];
  const error = new GitHubIntegrationError('unavailable', status, message, { reason, scopes, host });
  error.reason = reason;
  return error;
};

export const rateLimited = (retryAt) => (
  new GitHubIntegrationError('rate-limited', 429, 'GitHub rate limit reached. Try again shortly.', { retryAt })
);

export const failed = (message, status = 502) => new GitHubIntegrationError('failed', status, message, { message });

/**
 * Client input validation failure. Same body as `failed`, but HTTP 400 so
 * callers can distinguish bad input from upstream failures. Used for malformed
 * params and payloads, never for GitHub API responses.
 */
export const inputError = (message) => failed(message, 400);

export const isGitHubIntegrationError = (error) => error instanceof GitHubIntegrationError;

/** Replaces a secret, so text derived from a GitHub answer can go into errors and responses. */
export const redactSecret = (text, secret) => text.split(secret).join('[redacted]');

/**
 * The bodies of failed sub-reads by section, or nothing when all succeeded. A
 * failed section keeps its array as `[]` but is never authoritative empty:
 * callers render the error.
 */
export const sectionErrorsOf = (settledSections) => {
  const errors = Object.entries(settledSections)
    .filter(([, settled]) => settled.status === 'rejected')
    .map(([name, { reason }]) => [name, isGitHubIntegrationError(reason) ? reason.body : { kind: 'failed', message: 'GitHub request failed' }]);
  return errors.length > 0 ? Object.fromEntries(errors) : undefined;
};
