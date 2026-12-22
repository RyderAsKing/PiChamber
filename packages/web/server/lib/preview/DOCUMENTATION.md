# Preview proxy

Shows a dev server's pages inside PiChamber's own origin, so the Browser panel
can frame them, read their console output, and pick elements.

- `proxy-runtime.js` registers targets (`POST /api/preview/targets`) and
  proxies their pages and WebSockets under `/api/preview/proxy/<id>/`. A
  target lasts 30 minutes and opens only with its token, from the address or
  its own cookie. The dev server never sees PiChamber's cookies, tokens, or
  origin. A preview that cannot open says why in
  `x-pichamber-preview-target-error`: `missing`, `expired`, or `invalid-token`.
- `target-url.js` decides what may be previewed: loopback servers, or with
  `allowExternal` only public addresses.
- `rewrite.js` points the addresses in HTML, CSS, JavaScript, and redirects at
  the proxy, and changes the page's CSP so it can be framed and the bridge may
  run, keeping its other rules.
- `bridge-script.js` is the script added to each page: it reports console
  output and failures, sends the page's own requests through the proxy, and
  picks elements. Its messages are read by
  `packages/ui/src/lib/preview/previewTypes.ts` and `PreviewPane.tsx`.
