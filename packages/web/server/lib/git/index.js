// Git library public entrypoint
// Re-exports all Git operations from the service module.
//
// Invariant: PiChamber never writes git config for identity or credentials.
// The retired commit-author profiles feature was removed; any previously
// saved profiles file or previously written repo config is left untouched.

export * from './service.js';
