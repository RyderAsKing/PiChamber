import fs from 'fs';
import { fileURLToPath, pathToFileURL } from 'url';

// The package build writes this self-contained bundle of @simplewebauthn/server
// (scripts/bundle-webauthn.mjs). Published packages and desktop builds ship it;
// a source checkout that has not run the build has no bundle and loads the
// dependency instead.
const VENDORED_LIBRARY_PATH = fileURLToPath(new URL('../../vendor/simplewebauthn-server.js', import.meta.url));
const PACKAGE_JSON_PATH = fileURLToPath(new URL('../../../package.json', import.meta.url));
const PACKAGE_NAME = '@simplewebauthn/server';

// The bundle's first line names the version it was built from.
const readBundledVersion = (vendoredPath) => {
  const descriptor = fs.openSync(vendoredPath, 'r');
  try {
    const head = Buffer.alloc(256);
    const length = fs.readSync(descriptor, head, 0, head.length, 0);
    const match = /from @simplewebauthn\/server@(\S+?)\. Do not edit\./.exec(head.toString('utf8', 0, length));
    return match ? match[1] : null;
  } finally {
    fs.closeSync(descriptor);
  }
};

const readPinnedVersion = (packageJsonPath) => {
  try {
    const manifest = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8'));
    return manifest.dependencies?.[PACKAGE_NAME] ?? manifest.devDependencies?.[PACKAGE_NAME] ?? null;
  } catch {
    return null;
  }
};

// The bundle wins unless it was built from a different version than the one
// package.json pins, which only happens in a source checkout that bumped the
// library after its last build.
const resolveLibrarySpecifier = (vendoredPath, packageJsonPath) => {
  if (!fs.existsSync(vendoredPath)) {
    return PACKAGE_NAME;
  }
  const bundledVersion = readBundledVersion(vendoredPath);
  const pinnedVersion = readPinnedVersion(packageJsonPath);
  if (pinnedVersion && bundledVersion !== pinnedVersion) {
    console.warn(
      `[UI Passkeys] Ignoring ${vendoredPath}: it was built from ${PACKAGE_NAME}@${bundledVersion ?? 'an unknown version'}, `
        + `but package.json pins ${pinnedVersion}. Run \`bun run build:webauthn\` in packages/web to rebuild it.`,
    );
    return PACKAGE_NAME;
  }
  return pathToFileURL(vendoredPath).href;
};

/**
 * Returns a function that loads the WebAuthn library once, on first use.
 *
 * Loading happens on the first passkey ceremony, not at startup: if the
 * library cannot load, passkeys fail with a 503 and the rest of the server
 * keeps running. The unbundled dependency throws while it loads when a package
 * manager leaves several copies of @peculiar/asn1-schema on disk (issue #290);
 * the bundle avoids that. The first result, failure included, is reused until
 * restart, and the failure is logged once.
 */
export const createWebAuthnLibraryLoader = ({
  vendoredPath = VENDORED_LIBRARY_PATH,
  packageJsonPath = PACKAGE_JSON_PATH,
  importLibrary = (specifier) => import(specifier),
} = {}) => {
  let libraryPromise = null;

  return () => {
    libraryPromise ??= Promise.resolve()
      .then(() => importLibrary(resolveLibrarySpecifier(vendoredPath, packageJsonPath)))
      .catch((error) => {
        console.error(`[UI Passkeys] Failed to load ${PACKAGE_NAME}:`, error);
        const unavailable = new Error('Passkeys are unavailable on this server. Sign in with the password instead.');
        unavailable.statusCode = 503;
        throw unavailable;
      });
    return libraryPromise;
  };
};

export const loadWebAuthnLibrary = createWebAuthnLibraryLoader();
