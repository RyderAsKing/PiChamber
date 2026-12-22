// Readers for the values that may cross the public boundary (`/api/pi/*`),
// from a daemon's answer or a request, and the errors for those that may not.

export const codedError = (code, extra) => Object.assign(new Error(code), { code, ...extra });

/** Refuse a daemon answer that does not have the expected shape. */
export const requireShape = (valid) => {
  if (!valid) throw codedError('DAEMON_PROTOCOL_MISMATCH');
};

/** Refuse a request whose input is not valid. */
export const requireInput = (valid) => {
  if (!valid) throw codedError('INVALID_ARGUMENT');
};

export const isOptional = (type, value) => value === undefined || typeof value === type;
export const isRecord = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

// Field readers. Each returns the value that may cross the public boundary,
// or undefined, which JSON leaves out: a bad optional field is dropped
// instead of failing its message, row or event.
export const asIs = (value) => value;
export const string = (value) => (typeof value === 'string' ? value : undefined);
export const nonEmptyString = (value) => (typeof value === 'string' && value.length > 0 ? value : undefined);
export const stringUpTo = (max) => (value) => (nonEmptyString(value)?.length <= max ? value : undefined);
export const clipped = (max) => (value) => string(value)?.slice(0, max);
export const nonEmptyClipped = (max) => (value) => nonEmptyString(value)?.slice(0, max);
export const matching = (pattern) => (value) => (typeof value === 'string' && pattern.test(value) ? value : undefined);
export const number = (value) => (Number.isFinite(value) ? value : undefined);
export const wholeNumber = (value) => (Number.isFinite(value) ? Math.floor(value) : undefined);
export const amount = (value) => (Number.isFinite(value) && value >= 0 ? value : undefined);
export const wholeAmount = (value) => wholeNumber(amount(value));
export const integer = (value) => (Number.isSafeInteger(value) ? value : undefined);
export const index = (value) => (Number.isSafeInteger(value) && value >= 0 ? value : undefined);
export const positiveInteger = (value) => (Number.isSafeInteger(value) && value > 0 ? value : undefined);
export const boolean = (value) => (typeof value === 'boolean' ? value : undefined);
export const flag = (value) => (value === true ? true : undefined);
export const oneOf = (...values) => (value) => (values.includes(value) ? value : undefined);
export const listOf = (project, max = Infinity) => (value) => (Array.isArray(value)
  ? value.map(project).filter((item) => item !== undefined && item !== null).slice(0, max)
  : undefined);

/** The named fields of `source`, each through its reader, without the undefined ones. */
export const pick = (source, readers) => {
  const picked = {};
  for (const [field, read] of Object.entries(readers)) {
    const value = read(source?.[field]);
    if (value !== undefined) picked[field] = value;
  }
  return picked;
};

/** `pick`, refusing the daemon's answer when one of its fields is not usable. */
export const pickAll = (source, readers) => {
  const picked = pick(source, readers);
  requireShape(Object.keys(picked).length === Object.keys(readers).length);
  return picked;
};

/** A stable error or reason code (`NO_LANDLOCK`): never free text. */
export const reasonCode = matching(/^[A-Z][A-Z0-9_]{1,63}$/);
export const entryId = stringUpTo(512);
export const entryType = stringUpTo(256);
