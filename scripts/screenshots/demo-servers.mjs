// Local stand-ins for the outside services some pages need, so a capture
// never reaches the network and always shows the same thing.
import { createServer } from 'node:http';

export const DEMO_SITE_PORT = Number(process.env.DEMO_SITE_PORT || 4777);
export const DEMO_NPM_PORT = Number(process.env.DEMO_NPM_PORT || 4778);
export const DEMO_SITE = `http://localhost:${DEMO_SITE_PORT}`;
export const DEMO_SITE_TITLE = 'Acme dashboard';

const npmPackage = (name, version, maintainer, weekly, keywords, description, manifest = {}) => ({
  downloads: weekly,
  manifest: {
    name,
    version,
    description,
    keywords: ['pi-package', ...keywords],
    date: '2026-11-02T10:00:00.000Z',
    license: 'MIT',
    maintainers: [{ username: maintainer }],
    links: { repository: `https://github.com/demo-dev/${name.split('/').at(-1)}` },
    pi: { extensions: ['./index.ts'] },
    ...manifest,
  },
});

// Every name is made up.
const PACKAGES = [
  npmPackage('pi-web-reader', '2.4.1', 'lena-k', 18_400, ['web', 'search', 'fetch'],
    'Search the web and read pages as clean markdown, with citations the agent can quote.'),
  npmPackage('@acme/pi-review-gate', '1.3.0', 'acme-tools', 2_150, ['pichamber', 'review', 'permissions', 'safety'],
    'Ask before risky shell commands, with a review panel in PiChamber and a prompt in the terminal.', { pichamber: { apiVersion: 1 } }),
  npmPackage('pi-todo-board', '0.9.3', 'mo-ellis', 7_830, ['todo', 'tasks', 'planning'],
    'A todo list the agent keeps up to date as it works, with a /todos command.'),
  npmPackage('pi-lint-lens', '1.1.0', 'demo-dev', 5_020, ['lint', 'eslint', 'diagnostics'],
    'Runs your linters after each edit and hands the agent the errors it introduced.', { pi: { extensions: ['./index.ts'], skills: ['./skills'] } }),
  npmPackage('pi-team-agents', '0.4.2', 'quill-labs', 1_260, ['subagent', 'agents', 'parallel'],
    'Send tasks to parallel subagents with their own models and context.'),
  npmPackage('pi-commit-coach', '3.0.0', 'demo-dev', 940, ['git', 'commit'],
    'Writes commit messages from the staged diff in your project\'s style.'),
  npmPackage('@acme/pi-theme-dusk', '1.0.2', 'acme-tools', 310, ['theme'],
    'A low-contrast dark theme for Pi in the terminal.', { pi: { themes: ['./themes'] } }),
];

export const FEATURED = {
  version: 1,
  // Newer than any built-in list, so the seeded one is shown.
  updated: '2099-01-01',
  featured: [
    { name: 'pi-web-reader', note: 'Gives the agent the web, with sources.' },
    { name: '@acme/pi-review-gate', note: 'Review risky commands before they run.' },
    { name: 'pi-todo-board' },
  ],
  hidden: [],
};

/** Keeps packages with every asked keyword and lists those that match the words first, as npm does. */
const searchPackages = (params) => {
  const query = params.get('text') ?? '';
  const keywords = [...query.matchAll(/keywords:(\S+)/g)].map((match) => match[1]);
  const words = query.replace(/keywords:\S+/g, ' ').toLowerCase().split(/\s+/).filter(Boolean);
  const matches = ({ manifest }) => {
    const text = [manifest.name, manifest.description, ...manifest.keywords].join(' ').toLowerCase();
    return words.length === 0 || words.some((word) => text.includes(word));
  };
  const found = PACKAGES
    .filter(({ manifest }) => keywords.every((keyword) => manifest.keywords.includes(keyword)))
    .sort((left, right) => matches(right) - matches(left) || right.downloads - left.downloads);
  const from = Number(params.get('from') ?? 0);
  const size = Number(params.get('size') ?? 20);
  return {
    total: found.length,
    objects: found.slice(from, from + size).map(({ manifest, downloads }) => ({ package: manifest, downloads: { weekly: downloads } })),
  };
};

/** npm's search, latest-manifest and weekly-downloads endpoints, and a speech-model host that refuses every file. */
const answerNpm = (request, response) => {
  const url = new URL(request.url, 'http://localhost');
  const path = decodeURIComponent(url.pathname);
  if (/^\/[^/]+\/[^/]+\/resolve\//.test(path)) {
    response.writeHead(503, { 'content-type': 'text/plain' }).end('demo model host is unavailable');
    return;
  }
  const named = (prefix, suffix) => PACKAGES.find(({ manifest }) => path === `${prefix}${manifest.name}${suffix}`);
  const latest = named('/', '/latest');
  const counted = named('/downloads/point/last-week/', '');
  let body = null;
  if (path === '/-/v1/search') body = searchPackages(url.searchParams);
  else if (latest) body = latest.manifest;
  else if (counted) body = { downloads: counted.downloads, package: counted.manifest.name };
  response.writeHead(body ? 200 : 404, { 'content-type': 'application/json' }).end(JSON.stringify(body ?? { error: 'not found' }));
};

const DASHBOARD = `<!doctype html><html><head><title>${DEMO_SITE_TITLE}</title>
<style>body{margin:0;font:15px system-ui,sans-serif;color:#1f2933;background:#f5f7fa}
header{padding:16px 24px;background:#1f2933;color:#fff;font-weight:600}
main{padding:24px;display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:16px}
section{background:#fff;border:1px solid #d9e2ec;border-radius:8px;padding:16px}
b{display:block;font-size:26px;margin-top:6px}</style></head>
<body><header>Acme dashboard</header><main>
<section>Orders today<b>128</b></section><section>Revenue<b>$9,412</b></section>
<section>Refunds<b>3</b></section><section>Active users<b>1,204</b></section>
</main></body></html>`;

const EXPORTS = `<!doctype html><html><head><title>Acme exports</title></head>
<body style="margin:0;font:15px system-ui,sans-serif;padding:24px">Your exports are downloading.
<script>
const a = document.createElement('a'); a.href = '/files/acme-report.pdf'; a.download = 'acme-report.pdf'; document.body.append(a); a.click();
</script></body></html>`;

const MB = 1024 * 1024;

/** A project's dev server, with one download that finishes and one that stops partway and stays open. */
const answerSite = (request, response) => {
  const download = (name, type, size) => response.writeHead(200, {
    'content-type': type, 'content-length': size, 'content-disposition': `attachment; filename="${name}"`,
  });
  if (request.url === '/files/acme-report.pdf') {
    const report = Buffer.alloc(Math.round(2.4 * MB), 1);
    download('acme-report.pdf', 'application/pdf', report.length).end(report);
  } else if (request.url === '/files/acme-dataset.zip') {
    download('acme-dataset.zip', 'application/zip', 180 * MB).write(Buffer.alloc(42 * MB, 2));
  } else {
    response.writeHead(200, { 'content-type': 'text/html' }).end(request.url === '/exports' ? EXPORTS : DASHBOARD);
  }
};

const SERVERS = {
  site: { title: 'demo site', port: DEMO_SITE_PORT, variable: 'DEMO_SITE_PORT', answer: answerSite },
  npm: { title: 'demo npm registry', port: DEMO_NPM_PORT, variable: 'DEMO_NPM_PORT', answer: answerNpm },
};

/**
 * Starts the named servers. One that cannot start (its port is taken) only
 * leaves its reason in `errors`, so pages that do not need it still capture.
 */
export const startDemoServers = async (names) => {
  const running = [];
  const errors = {};
  for (const name of names) {
    const { title, port, variable, answer } = SERVERS[name];
    const server = createServer(answer);
    await new Promise((done, fail) => server.once('error', fail).listen(port, '127.0.0.1', done))
      .then(() => running.push(server))
      .catch((error) => { errors[name] = `the ${title} could not start on port ${port} (${error.message}); set ${variable} to a free port`; });
  }
  return {
    errors,
    close: () => {
      for (const server of running) {
        server.close();
        // The server browser keeps its page, and so its connection, open.
        server.closeAllConnections();
      }
    },
  };
};
