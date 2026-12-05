// Entry for scripts/bundle-webauthn.mjs. @peculiar/x509 (pulled in by
// @simplewebauthn/server) uses tsyringe, which needs the Reflect metadata
// polyfill loaded before it, so it comes first.
import 'reflect-metadata';

export {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from '@simplewebauthn/server';
