import { getStartupServicePaths } from './cli-startup.js';
import { hasUiPasswordConfigured } from './cli-network.js';
import { PromptCancelled, ask, confirm, logStatus, password, select, text } from '../cli-output.js';

const clackPrompts = { select, text, password, confirm };

/** Whether a flag already says how to serve. The interactive setup is only for a command without any. */
export function hasServerSettings(options) {
  return Boolean(options.explicitPort || options.lan || options.host || options.explicitUiPassword
    || options.apiOnly || options.publicUrl || options.foreground);
}

const PURPOSES = {
  // Port 0 is any free one, which a service cannot keep.
  serve: { minPort: 0, cancelled: 'Server setup cancelled.', review: 'Review server', confirm: 'Start this server?' },
  startup: { minPort: 1, cancelled: 'Startup setup cancelled.', review: 'Review startup service', confirm: 'Install and start this service?' },
};

/** Asks how to serve, for `serve` or for the `startup` service, and returns the options with the answers. */
export async function askServerSettings(options, purpose, prompts = clackPrompts) {
  const { minPort, cancelled, review, confirm: question } = PURPOSES[purpose];
  const answerTo = (prompt) => ask(prompt, cancelled);

  const access = await answerTo(prompts.select({
    message: 'Where should PiChamber be accessible?',
    options: [
      { value: 'local', label: 'This machine only', hint: 'recommended' },
      { value: 'lan', label: 'Local network', hint: 'other devices on your LAN or Wi-Fi' },
      { value: 'custom', label: 'Custom bind address' },
    ],
    initialValue: 'local',
  }));
  const host = access === 'custom'
    ? (await answerTo(prompts.text({
      message: 'Bind address',
      initialValue: '127.0.0.1',
      validate: (value) => (value?.trim() ? undefined : 'Enter a bind address.'),
    }))).trim()
    : { local: '127.0.0.1', lan: '0.0.0.0' }[access];

  const port = Number(await answerTo(prompts.text({
    message: 'Port',
    initialValue: String(options.port),
    validate: (value) => (/^\s*\d+\s*$/.test(value ?? '') && Number(value) >= minPort && Number(value) <= 65535
      ? undefined
      : `Enter a port from ${minPort} to 65535.`),
  })));

  const isExposed = access !== 'local';
  const isConfigured = hasUiPasswordConfigured(options.uiPassword);
  const protection = await answerTo(prompts.select({
    message: isExposed ? 'Choose a required UI password' : 'Protect the UI with a password?',
    options: [
      ...(isConfigured ? [{ value: 'configured', label: 'Use the configured password' }] : []),
      { value: 'enter', label: 'Enter a password' },
      { value: 'generate', label: 'Generate a secure password' },
      ...(!isExposed && !isConfigured ? [{ value: 'none', label: 'No password', hint: 'local access only' }] : []),
    ],
    initialValue: isConfigured ? 'configured' : (isExposed ? 'generate' : 'none'),
  }));
  let uiPassword = isConfigured ? options.uiPassword : undefined;
  // Empty: the server makes one.
  if (protection === 'generate') uiPassword = '';
  if (protection === 'enter') {
    uiPassword = await answerTo(prompts.password({
      message: 'UI password',
      validate: (value) => (value ? undefined : 'Enter a password.'),
    }));
    await answerTo(prompts.password({
      message: 'Confirm UI password',
      validate: (value) => (value === uiPassword ? undefined : 'Passwords do not match.'),
    }));
  }
  const settings = {
    ...options,
    host,
    lan: access === 'lan',
    port,
    explicitPort: true,
    uiPassword,
    explicitUiPassword: protection === 'enter' || protection === 'generate',
  };

  const summary = [
    `Access: ${access === 'local' ? 'this machine only' : host}`,
    `Port: ${port || 'automatic'}`,
    `Authentication: ${{ none: 'disabled', generate: 'generated password' }[protection] ?? 'enabled'}`,
  ];
  if (purpose === 'serve') {
    const content = await answerTo(prompts.select({
      message: 'What should this server provide?',
      options: [
        { value: 'ui', label: 'Browser UI and API', hint: 'recommended' },
        { value: 'api', label: 'API only', hint: 'for paired clients' },
      ],
      initialValue: 'ui',
    }));
    const mode = await answerTo(prompts.select({
      message: 'How should the server run?',
      options: [
        { value: 'daemon', label: 'In the background', hint: 'recommended' },
        { value: 'foreground', label: 'In the foreground', hint: 'for process managers' },
      ],
      initialValue: 'daemon',
    }));
    Object.assign(settings, { apiOnly: content === 'api', foreground: mode === 'foreground' });
    summary.push(`Content: ${settings.apiOnly ? 'API only' : 'browser UI and API'}`, `Process: ${settings.foreground ? 'foreground' : 'background'}`);
  } else {
    const { scope, platform } = getStartupServicePaths();
    summary.push(`Service: ${scope ?? platform}`);
  }

  logStatus('info', review, summary.join('\n'));
  if (!await answerTo(prompts.confirm({ message: question, initialValue: true }))) throw new PromptCancelled(cancelled);
  return settings;
}
