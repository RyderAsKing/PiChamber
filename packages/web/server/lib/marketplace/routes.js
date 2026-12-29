// Authenticated marketplace routes (the global `/api` auth gate applies).
// They read npm and the featured list only; installing goes through the
// daemon (`POST /api/pi/extensions/packages`, see ../pi/routes.js).

const STATUS_BY_CODE = {
  INVALID_MARKETPLACE_REQUEST: 400,
  MARKETPLACE_PACKAGE_NOT_FOUND: 404,
  MARKETPLACE_UNAVAILABLE: 502,
  MARKETPLACE_OFFLINE: 503,
};

const optionalString = (value, max) => value === undefined || (typeof value === 'string' && value.length <= max);

export const registerMarketplaceRoutes = (app, { service }) => {
  /** Answers with what `read(query)` returns, or 400 when it returns nothing. */
  const route = (name, read) => app.get(`/api/pi/marketplace/${name}`, async (req, res) => {
    try {
      const body = await read(req.query);
      if (body) res.json(body);
      else res.status(400).json({ error: { code: 'INVALID_MARKETPLACE_REQUEST' } });
    } catch (error) {
      const code = Object.hasOwn(STATUS_BY_CODE, error?.code) ? error.code : 'MARKETPLACE_UNAVAILABLE';
      if (code === 'MARKETPLACE_UNAVAILABLE') console.warn('[marketplace] request failed', error?.message ?? error);
      res.status(STATUS_BY_CODE[code]).json({ error: { code } });
    }
  });

  // `?q=` search text, `?from=` npm offset, `?pichamber=1` PiChamber-ready only.
  route('search', ({ q, from, pichamber }) => {
    const offset = Number(from ?? 0);
    const valid = optionalString(q, 500) && optionalString(from, 8) && optionalString(pichamber, 1)
      && Number.isInteger(offset) && offset >= 0;
    return valid && service.search({ query: q ?? '', from: offset, pichamberOnly: pichamber === '1' });
  });

  route('featured', () => service.featured());

  // A query parameter, since scoped names carry a slash.
  route('package', ({ name }) => typeof name === 'string' && service.packageDetail(name));

  // `?names=a,b`: latest versions, for update checks on installed packages.
  route('versions', ({ names }) => typeof names === 'string' && names.length <= 12_000
    && service.versions(names.length === 0 ? [] : names.split(',')));
};
