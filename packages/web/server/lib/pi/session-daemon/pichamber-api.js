// PiChamber's extension API: the functions on `globalThis.pichamber`.
//
// They live on PiChamber's own object, not on Pi's `ctx.ui`, so a method Pi
// adds later with the same name and another shape cannot be shadowed by ours.
// Every function takes the tool or handler `ctx` first.
//
// The session's ui context carries the working implementations under a
// Symbol key. A Symbol cannot collide with any name Pi adds, and Pi's runner
// copies the ui context with an object spread, which keeps own symbol
// properties. `pichamber.x(ctx, ...)` reads them back from `ctx.ui`, so no
// session lookup is needed: `ctx` already identifies the session.

/** The one extension API version. A breaking change raises it. */
export const PICHAMBER_API_VERSION = 1;

export const PICHAMBER_API = Symbol.for('pichamber.api');

/** Every function of the API. `pichamber.d.ts` declares the same names. */
export const PICHAMBER_API_FUNCTIONS = Object.freeze(['choose', 'form', 'openUrl', 'card', 'control', 'panel']);

/**
 * `{ apiVersion, choose, form, openUrl, card, control, panel }`. Every call returns
 * a promise; a `ctx` with no PiChamber session behind it rejects with a
 * `TypeError` and never throws synchronously.
 *
 * Extensions run inside the session daemon, which has no process-wide
 * rejection handler, and Node ends a process on an unhandled rejection. A
 * call an extension fires without awaiting must not take every session down
 * with it, so each returned promise is marked handled: a caller that awaits
 * still gets the rejection, and one that does not loses only its own error.
 */
export const createPichamberApi = () => {
  const api = { apiVersion: PICHAMBER_API_VERSION };
  for (const name of PICHAMBER_API_FUNCTIONS) {
    const call = async (ctx, ...args) => {
      const impl = ctx?.ui?.[PICHAMBER_API]?.[name];
      if (typeof impl !== 'function') {
        throw new TypeError(`pichamber.${name} needs the tool or handler \`ctx\` of a PiChamber session as its first argument.`);
      }
      return impl(...args);
    };
    api[name] = (ctx, ...args) => {
      const result = call(ctx, ...args);
      result.catch(() => {});
      return result;
    };
  }
  return Object.freeze(api);
};
