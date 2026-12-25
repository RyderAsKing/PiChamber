import { suggestName } from './cli-args.js';
import { EXIT_CODE, TunnelCliError } from './cli-errors.js';
import { DEFAULT_TUNNEL_PROVIDER_CAPABILITIES } from './cli-tunnel-capabilities.js';
import {
  findProfile,
  formatProfileTokenStatus,
  loadProfiles,
  lowerTrimmed,
  profileTitle,
  redactProfileForOutput,
  requireProfile,
  resolveToken,
  saveProfile,
  trimmed,
  writeTunnelProfilesToDisk,
} from './cli-tunnel-profiles.js';
import { askRequiredText } from './cli-tunnel-utils.js';
import {
  PromptCancelled,
  ask,
  boldText,
  intro,
  outro,
  log,
  confirm,
  password,
  canPrompt,
  printResult,
  logStatus,
} from '../cli-output.js';

const CANCELLED = 'Profile add cancelled.';

const profileLine = (profile) => `${profile.name} ${profile.provider}/${profile.mode} ${profile.hostname}`;

function requireNamedProfile(profiles, options, sub) {
  const name = trimmed(options.name);
  if (!name) throw new Error(`\`tunnel profile ${sub}\` requires --name <name>.`);
  return requireProfile(profiles, name, options.provider);
}

function listProfiles(options, saved) {
  const provider = lowerTrimmed(options.provider);
  const profiles = provider ? saved.filter((entry) => entry.provider === provider) : saved;
  printResult(options, {
    json: { profiles: profiles.map((entry) => redactProfileForOutput(entry, options.showSecrets)) },
    quiet: profiles.map(profileLine),
    human() {
      intro('Tunnel Profiles');
      for (const profile of profiles) {
        logStatus('success', profileTitle(profile), `${profile.hostname} ${formatProfileTokenStatus(profile, options.showSecrets)}`);
      }
      outro(`${profiles.length} profile(s)`);
    },
  });
}

function showProfile(options, profiles) {
  const profile = requireNamedProfile(profiles, options, 'show');
  const tokenStatus = formatProfileTokenStatus(profile, options.showSecrets);
  printResult(options, {
    json: { profile: redactProfileForOutput(profile, options.showSecrets) },
    quiet: `${profileLine(profile)} ${tokenStatus}`,
    human() {
      intro('Tunnel Profile');
      logStatus('success', profileTitle(profile), `${profile.hostname} ${tokenStatus}`);
      outro('show complete');
    },
  });
}

function removeProfile(options, profiles) {
  const profile = requireNamedProfile(profiles, options, 'remove');
  writeTunnelProfilesToDisk(profiles.filter((entry) => entry.id !== profile.id));
  printResult(options, {
    json: { ok: true, removed: redactProfileForOutput(profile, options.showSecrets) },
    quiet: `removed ${profileLine(profile)}`,
    human() {
      intro('Tunnel Profile Removed');
      logStatus('success', profileTitle(profile), profile.hostname);
      outro('remove complete');
    },
  });
}

/** Asks for what the flags left out. */
async function completeProfile(given, profiles) {
  const provider = given.provider || DEFAULT_TUNNEL_PROVIDER_CAPABILITIES[0].provider;
  const name = given.name || await askRequiredText('Profile name (Enter to accept/edit)', 'prod-main', 'Profile name is required.', CANCELLED);
  const saved = findProfile(profiles, provider, name);
  const hostname = given.hostname
    || await askRequiredText('Tunnel hostname (Enter to accept/edit)', saved?.hostname || 'app.example.com', 'Hostname is required.', CANCELLED);
  let { token } = given;
  if (!token && saved && await ask(confirm({ message: `Reuse saved token for profile '${saved.name}'?`, initialValue: true }), CANCELLED)) {
    token = saved.token;
  }
  token ||= trimmed(await ask(password({ message: `Enter tunnel token for profile '${name}'` }), CANCELLED));
  if (!token) throw new PromptCancelled(CANCELLED);
  return { provider, mode: given.mode || 'managed-remote', name, hostname, token };
}

async function addProfile(options, profiles) {
  const interactive = canPrompt(options);
  const given = {
    provider: lowerTrimmed(options.provider),
    mode: lowerTrimmed(options.mode),
    name: trimmed(options.name),
    hostname: trimmed(options.hostname),
    token: trimmed(resolveToken(options)),
  };
  const profile = interactive ? await completeProfile(given, profiles) : given;
  const { provider, mode, name, hostname, token } = profile;
  if (!provider || !mode || !name || !hostname) {
    throw new Error('`tunnel profile add` requires --provider, --mode managed-remote, --name, and --hostname.');
  }
  if (!token) throw new Error('`tunnel profile add` requires a token (--token, --token-file, or --token-stdin).');
  if (mode !== 'managed-remote') throw new Error('`tunnel profile add` currently supports only --mode managed-remote.');

  const exists = Boolean(findProfile(profiles, provider, name));
  if (options.dryRun) {
    printResult(options, {
      json: {
        ok: true,
        dryRun: true,
        action: exists ? 'overwrite' : 'create',
        profile: redactProfileForOutput(profile, options.showSecrets),
      },
      human() {
        intro('Tunnel Profile Add (dry-run)');
        logStatus('info', `Would ${exists ? 'overwrite' : 'create'}: ${profileTitle(profile)}`, `${hostname} ${formatProfileTokenStatus(profile, options.showSecrets)}`);
        outro('dry-run complete (no changes applied)');
      },
    });
    return;
  }

  if (exists && !options.force) {
    const question = `Profile '${name}' already exists for provider '${provider}'.`;
    if (!interactive) throw new Error(`${question} Use --force to overwrite.`);
    if (!await ask(confirm({ message: `${question} Overwrite?` }), CANCELLED)) throw new PromptCancelled(CANCELLED);
  }

  const added = saveProfile(profiles, profile);
  printResult(options, {
    json: { ok: true, profile: redactProfileForOutput(added, options.showSecrets) },
    quiet: `saved ${profileLine(added)}`,
    human() {
      console.log('');
      intro(boldText('Tunnel Profile Saved'));
      logStatus('success', profileTitle(added), `${added.hostname} ${formatProfileTokenStatus(added, options.showSecrets)}`);
      logStatus('info', '[START_PROFILE]', `pichamber tunnel start --profile ${added.name}`);
      outro('save complete');
    },
  });
}

const SUBCOMMANDS = { list: listProfiles, show: showProfile, add: addProfile, remove: removeProfile };

export async function tunnelProfileCommand(options, action) {
  const sub = lowerTrimmed(action);
  const known = Object.keys(SUBCOMMANDS);
  if (!sub) {
    printResult(options, {
      json: { command: 'tunnel profile', subcommands: known },
      human() {
        intro('Tunnel Profile');
        logStatus('info', 'Available subcommands', known.join(', '));
        log.step('List profiles: `pichamber tunnel profile list`');
        log.step('Show one profile: `pichamber tunnel profile show --name <name>`');
        log.step('Add profile: `pichamber tunnel profile add --provider cloudflare --mode managed-remote --name <name> --hostname <host> --token <token>`');
        log.step('Remove profile: `pichamber tunnel profile remove --name <name>`');
        outro('Choose a subcommand');
      },
    });
    return;
  }
  if (!Object.hasOwn(SUBCOMMANDS, sub)) {
    throw new TunnelCliError(`Unknown tunnel profile subcommand '${sub}'.${suggestName(sub, known)} Use 'pichamber tunnel help'.`, EXIT_CODE.USAGE_ERROR);
  }
  await SUBCOMMANDS[sub](options, loadProfiles(options));
}
