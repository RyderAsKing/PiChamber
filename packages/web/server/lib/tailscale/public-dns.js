import dns from 'node:dns';

// This machine's own resolver would answer from MagicDNS, or from a cached
// "no such name", so only public ones show what the internet sees.
const PUBLIC_DNS_SERVERS = ['1.1.1.1', '8.8.8.8'];

// The first record of a Funnel name takes about 10 to 15 minutes.
const FAST_WINDOW_MS = 20 * 60_000;
const FAST_INTERVAL_MS = 30_000;
const SLOW_INTERVAL_MS = 2 * 60_000;

/** Whether a name has a public address: `ready`, `pending` when it has none yet, or `unknown` when nobody could say. */
export const createPublicDnsCheck = (createResolver = (options) => new dns.promises.Resolver(options)) => async (hostname) => {
  const resolver = createResolver({ timeout: 3000, tries: 1 });
  resolver.setServers(PUBLIC_DNS_SERVERS);
  const answers = await Promise.allSettled([resolver.resolve4(hostname), resolver.resolve6(hostname)]);
  if (answers.some(({ value }) => value?.length > 0)) return 'ready';
  return answers.every(({ reason }) => ['ENOTFOUND', 'ENODATA'].includes(reason?.code)) ? 'pending' : 'unknown';
};

/** Asks again and again until a name is public. */
export const createPublicDnsWatcher = (checkPublicDns) => {
  let watch = null;
  const stop = () => {
    clearTimeout(watch?.timer);
    watch = null;
  };
  return {
    stop,
    getState: () => watch?.state ?? 'pending',
    start(hostname) {
      stop();
      const mine = { state: 'pending', timer: null };
      watch = mine;
      const startedAt = Date.now();
      const check = async () => {
        const state = await checkPublicDns(hostname).catch(() => 'unknown');
        if (watch !== mine) return;
        mine.state = state;
        if (state === 'ready') return;
        mine.timer = setTimeout(check, Date.now() - startedAt < FAST_WINDOW_MS ? FAST_INTERVAL_MS : SLOW_INTERVAL_MS);
        mine.timer.unref?.();
      };
      void check();
    },
  };
};
