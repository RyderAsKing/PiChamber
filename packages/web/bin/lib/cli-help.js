import { DEFAULT_PORT } from './cli-args.js';

export function showHelp() {
  console.log(`
 PiChamber - Web interface for the Pi coding agent

USAGE:
  pichamber [COMMAND] [OPTIONS]

COMMANDS:
  serve          Configure and start the web server (guided in interactive terminals)
  stop           Stop running instance(s)
  restart        Stop and start the server
  status         Show server status
  tunnel         Tunnel lifecycle commands
  startup        Manage launch at system startup
  logs           Tail PiChamber logs
  pair           Generate URL/QR for connecting another client
  update         Check for and install updates
  version        Show the installed PiChamber version

OPTIONS:
  -p, --port              Web server port (default: ${DEFAULT_PORT})
  --host                  Bind address (default: 127.0.0.1)
  --hostname              Alias for --host outside tunnel commands
  --lan                   Bind to 0.0.0.0 for LAN access
  --server <url>          Public/server URL for pairing links
  --public-url <url>      Address a reverse proxy serves PiChamber at; devices pair through it first
  --tailscale             pair/serve: enable Tailscale remote access (tailnet-only serve)
  --public                With --tailscale: public internet via Funnel instead of tailnet-only
  --https-port <port>     Tailscale HTTPS port: 443, 8443, or 10000 (default: 443)
  --ui-password [password] Protect browser UI with a password (generates one when omitted)
  --api-only              Start API routes only, without serving browser UI assets
  --foreground            Run server in foreground (use with systemd/process managers)
  --no-daemon             Alias for --foreground
  -y, --yes               Confirm update without prompting
  --channel <stable|rc>    Override the saved server update channel
  -h, --help              Show help
  -v, --version           Show version

ENVIRONMENT:
  PICHAMBER_HOST               Bind address (e.g. 0.0.0.0 for all interfaces)
  PICHAMBER_UI_PASSWORD        Alternative to --ui-password flag
  PICHAMBER_API_ONLY           Set to true/1 to start API routes only
  PICHAMBER_PUBLIC_URL         Alternative to --public-url flag
  PICHAMBER_DATA_DIR           Override PiChamber data directory

EXAMPLES:
  pichamber                    # Start in daemon mode on default port 3000 (or free port)
  pichamber --port 8080        # Start on port 8080 (daemon)
  pichamber --lan --port 3002  # Start on LAN at 0.0.0.0:3002
  pichamber serve              # Walk through interactive server setup
  pichamber serve --foreground # Start in foreground without setup prompts
  pichamber pair --port 3000 --qr
  pichamber pair --server https://pichamber.example.com
  pichamber pair --tailscale --qr
  pichamber startup enable --lan --port 3002 --ui-password
                               # Login service on LAN at 0.0.0.0:3002
  pichamber tunnel help        # Show tunnel lifecycle help
  pichamber logs               # Follow logs for latest running instance
  pichamber version            # Show the installed version
`);
}

export function showStartupHelp() {
  console.log(`
 PiChamber Startup Commands

USAGE:
  pichamber startup <SUBCOMMAND> [OPTIONS]

DESCRIPTION:
  Installs a native startup service that runs pichamber serve --foreground.
  In an interactive terminal, enable walks through access, port, and password
  setup. Supplied flags keep the command non-interactive. Re-run enable to
  replace the stored command.

SUBCOMMANDS:
  status      Show startup integration status
  enable      Configure, install, and start native startup integration
  disable     Stop and remove native startup integration

ENABLE FLAGS:
  These become the serve command the login service runs.

  -p, --port <port>       Listen port (default: ${DEFAULT_PORT})
  --host <address>        Bind address (default: 127.0.0.1, this machine only)
  --hostname <address>    Alias for --host
  --lan                   Same as --host 0.0.0.0 — reachable on your LAN/Wi-Fi
  --ui-password [secret]  Required with --lan (omit the value to generate one)
  --api-only              API routes only, no browser UI
  --public-url <url>      Address a reverse proxy serves PiChamber at
  --no-env-snapshot       Do not copy the current shell environment
  --json                  Machine-readable JSON
  -q, --quiet             Suppress non-essential output

LAN ACCESS:
  Other devices on the same network need --lan and a UI password:

    pichamber startup enable --lan --port 3002 --ui-password

  Then open http://<this-computer-lan-ip>:3002 on those devices.

EXAMPLES:
  pichamber startup enable
      This machine only, port ${DEFAULT_PORT}

  pichamber startup enable --port 8080
      This machine only, port 8080

  pichamber startup enable --lan --port 3002 --ui-password
      LAN/Wi-Fi on port 3002 (password generated if omitted)

  pichamber startup enable --host 0.0.0.0 --port 3002 --ui-password secret
      Same as --lan, with an explicit password

  pichamber startup status
  pichamber startup disable
`);
}

/** `pair`, and `connect-url`, its deprecated name. */
export function showPairHelp(command = 'pair') {
  console.log(`
 PiChamber Pairing Links

USAGE:
  pichamber ${command} [OPTIONS]

DESCRIPTION:
  Generate a pichamber:// connection link for adding this server to another
  PiChamber app. If no server is running on the selected port, it starts one.
  ${command === 'pair' ? '(The previous name \`connect-url\` still works as a hidden alias.)' : 'NOTE: \`connect-url\` is a deprecated alias of \`pichamber pair\`.'}

OPTIONS:
  -p, --port <port>       Server port to use or start (default: ${DEFAULT_PORT})
  --host <address>        Bind address when starting the server
  --hostname <address>    Alias for --host
  --lan                   Bind to 0.0.0.0 for LAN access when starting
  --server <url>          Public URL saved into the connection link
  --server-url <url>      Alias for --server
  --public-url <url>      Reverse-proxy address to put first in the link
                          (default: the running server's --public-url, then
                          PICHAMBER_PUBLIC_URL). Ignored with --server.
  --tailscale             Enable Tailscale remote access on the running server
                          (tailnet-only serve) and include its URL in the link.
  --public                With --tailscale: public internet via Tailscale Funnel
                          instead of tailnet-only. Requires a UI password.
  --https-port <port>     Tailscale HTTPS port: 443, 8443, or 10000 (default: 443)
  --name <label>          Label saved with the remote client token
  --ui-password <value>   Protect browser access when UI routes are enabled
  --api-only              Start in headless/API-only mode when starting
  --qr                    Print a QR code for the connection link
  --json                  Output machine-readable JSON
  -q, --quiet             Print only the connection link
  -h, --help              Show this help

EXAMPLES:
  pichamber ${command} --port 3000 --qr
  pichamber ${command} --port 3000 --api-only --lan --server http://workstation.local:3000 --qr
  pichamber ${command} --server https://pichamber.example.com --name Workstation
  pichamber ${command} --tailscale --qr
  pichamber ${command} --tailscale --public --https-port 8443
`);
}

export function showTunnelHelp() {
  console.log(`
 Tunnel Lifecycle Commands

USAGE:
  pichamber tunnel <SUBCOMMAND> [OPTIONS]

SUBCOMMANDS:
  help        Show this tunnel help
  providers   Show available tunnel providers and capabilities
  ready       Check tunnel readiness for a provider
  doctor      Run deep tunnel diagnostics
  status      Show tunnel status
  start       Start a tunnel
  stop        Stop active tunnel (keep server running)
  profile     Manage saved managed-remote profiles

COMMON OPTIONS:
  -p, --port              Target PiChamber instance port
  --host                  Bind address when auto-starting an instance
  --lan                   Bind to 0.0.0.0 when auto-starting an instance
  --ui-password [password] Protect browser UI when auto-starting an instance (generates one when omitted)
  --api-only              Start API routes only when auto-starting an instance
  --json                  Output machine-readable JSON
  --all                   Apply to all running instances (doctor default, stop)

START OPTIONS:
  --provider <id>         Tunnel provider id (default: cloudflare)
  --mode <id>             Tunnel mode (required: managed-remote or managed-local)
  --profile <name>        Start tunnel from saved profile name
  --config [path]         Managed-local config path (optional)
  --token <token>         Managed-remote token (visible in process list)
  --token-file <path>     Read token from file (recommended)
  --token-stdin           Read token from stdin
  --hostname <hostname>   Managed-remote hostname
  --connect-ttl <value>   Connect-link TTL (e.g. 30m, 24h, 1d)
  --session-ttl <value>   Session TTL (e.g. 8h, 24h, 1d)
  --qr                    Print QR code for resulting tunnel URL
  --no-qr                 Disable QR output
  --dry-run               Validate inputs without applying changes

OUTPUT OPTIONS:
  --show-secrets          Show full tokens in output (default: redacted)
  --plain                 Disable colors and decorations
  -q, --quiet             Suppress non-essential output
  --json                  Output machine-readable JSON

BEHAVIOR NOTES:
  - One active tunnel per PiChamber instance.
  - Starting a different mode/provider replaces the current tunnel and revokes old connect links/sessions.
  - Connect links are one-time; generating a new link revokes the previous unused link.

PROFILE USAGE:
  pichamber tunnel profile list [--provider <id>] [--json]
  pichamber tunnel profile show --name <name> [--provider <id>] [--json]
  pichamber tunnel profile add --provider <id> --mode managed-remote --name <name> --hostname <host> --token <token> [--force] [--json]
  pichamber tunnel profile add --provider <id> --mode managed-remote --name <name> --hostname <host> --token-file <path> [--force] [--json]
  pichamber tunnel profile remove --name <name> [--provider <id>] [--json]

SHELL COMPLETION:
  pichamber tunnel completion bash   Generate Bash completion script
  pichamber tunnel completion zsh    Generate Zsh completion script
  pichamber tunnel completion fish   Generate Fish completion script

EXAMPLES:
  pichamber tunnel providers
  pichamber tunnel ready --provider cloudflare
  pichamber tunnel doctor --provider cloudflare
  pichamber tunnel status
  pichamber tunnel start --qr
  pichamber tunnel start --profile prod-main
  pichamber tunnel start --provider cloudflare --mode managed-remote --token-file ~/.secrets/cf-token --hostname app.example.com
  pichamber tunnel start --provider cloudflare --mode managed-local --config ~/.cloudflared/config.yml
  pichamber tunnel start --dry-run --provider cloudflare --mode managed-remote --token-file ~/.secrets/cf-token --hostname app.example.com
  echo "$TOKEN" | pichamber tunnel profile add --provider cloudflare --mode managed-remote --name prod-main --hostname app.example.com --token-stdin
  pichamber tunnel profile list --provider cloudflare
  pichamber tunnel profile list --json --show-secrets
  pichamber tunnel stop --port 3000
`);
}

const COMMANDS = {
  serve: 'Start the web server',
  stop: 'Stop running instance(s)',
  restart: 'Stop and start the server',
  status: 'Show server status',
  tunnel: 'Tunnel lifecycle commands',
  startup: 'Manage launch at system startup',
  logs: 'Tail PiChamber logs',
  pair: 'Generate a client pairing URL',
  'connect-url': 'Generate a client pairing URL (deprecated alias)',
  update: 'Check for and install updates',
  version: 'Show the installed version',
};

const TUNNEL_COMMANDS = {
  help: 'Show tunnel help',
  providers: 'Show available providers',
  ready: 'Check tunnel readiness',
  doctor: 'Run tunnel diagnostics',
  status: 'Show tunnel status',
  start: 'Start a tunnel',
  stop: 'Stop active tunnel',
  profile: 'Manage saved profiles',
  completion: 'Generate shell completion',
};

const PROFILE_COMMANDS = {
  list: 'List profiles',
  show: 'Show profile details',
  add: 'Add a profile',
  remove: 'Remove a profile',
};

const TUNNEL_START_FLAGS = {
  provider: 'Provider id',
  mode: 'Tunnel mode',
  profile: 'Profile name',
  config: 'Config path',
  token: 'Token',
  'token-file': 'Token file path',
  'token-stdin': 'Read token from stdin',
  hostname: 'Hostname',
  'dry-run': 'Validate without applying',
  qr: 'Show QR code',
};

const names = (list) => Object.keys(list).join(' ');
const zshList = (list) => Object.entries(list).map(([name, description]) => `    '${name}:${description}'`).join('\n');

const bashCompletion = () => `# Bash completion for pichamber tunnel
# Add to ~/.bashrc: eval "$(pichamber tunnel completion bash)"
_pichamber_tunnel() {
  local cur prev commands tunnel_commands profile_commands common_flags start_flags update_flags
  COMPREPLY=()
  cur="\${COMP_WORDS[COMP_CWORD]}"
  prev="\${COMP_WORDS[COMP_CWORD-1]}"

  commands="${names(COMMANDS)}"
  tunnel_commands="${names(TUNNEL_COMMANDS)}"
  profile_commands="${names(PROFILE_COMMANDS)}"
  common_flags="--port --host --lan --public-url --ui-password --api-only --foreground --no-daemon --json --all --help --version --plain --quiet --yes"
  pair_flags="--server --server-url --tailscale --public --https-port --name --qr --no-qr"
  start_flags="--provider --mode --profile --config --token --token-file --token-stdin --hostname --connect-ttl --session-ttl --qr --no-qr --dry-run --show-secrets"
  update_flags="--channel --yes"

  if [[ \${COMP_CWORD} -eq 1 ]]; then
    COMPREPLY=( $(compgen -W "\${commands}" -- "\${cur}") )
    return 0
  fi

  if [[ "\${COMP_WORDS[1]}" == "update" ]]; then
    if [[ "\${prev}" == "--channel" ]]; then
      COMPREPLY=( $(compgen -W "stable rc" -- "\${cur}") )
      return 0
    fi
    COMPREPLY=( $(compgen -W "\${update_flags} \${common_flags}" -- "\${cur}") )
    return 0
  fi

  if [[ "\${COMP_WORDS[1]}" == "tunnel" ]]; then
    if [[ \${COMP_CWORD} -eq 2 ]]; then
      COMPREPLY=( $(compgen -W "\${tunnel_commands}" -- "\${cur}") )
      return 0
    fi
    if [[ "\${COMP_WORDS[2]}" == "profile" && \${COMP_CWORD} -eq 3 ]]; then
      COMPREPLY=( $(compgen -W "\${profile_commands}" -- "\${cur}") )
      return 0
    fi
    if [[ "\${COMP_WORDS[2]}" == "completion" && \${COMP_CWORD} -eq 3 ]]; then
      COMPREPLY=( $(compgen -W "bash zsh fish" -- "\${cur}") )
      return 0
    fi
    if [[ "\${COMP_WORDS[2]}" == "start" ]]; then
      COMPREPLY=( $(compgen -W "\${start_flags} \${common_flags}" -- "\${cur}") )
      return 0
    fi
    COMPREPLY=( $(compgen -W "\${common_flags}" -- "\${cur}") )
    return 0
  fi

  if [[ "\${COMP_WORDS[1]}" == "pair" || "\${COMP_WORDS[1]}" == "connect-url" ]]; then
    COMPREPLY=( $(compgen -W "\${pair_flags} \${common_flags}" -- "\${cur}") )
    return 0
  fi

  COMPREPLY=( $(compgen -W "\${common_flags}" -- "\${cur}") )
  return 0
}
complete -F _pichamber_tunnel pichamber
`;

const zshCompletion = () => `#compdef pichamber
# Zsh completion for pichamber tunnel
# Add to ~/.zshrc: eval "$(pichamber tunnel completion zsh)"

_pichamber() {
  local -a commands tunnel_commands profile_commands

  commands=(
${zshList(COMMANDS)}
  )

  tunnel_commands=(
${zshList(TUNNEL_COMMANDS)}
  )

  profile_commands=(
${zshList(PROFILE_COMMANDS)}
  )

  _arguments -C \\
    '1:command:->command' \\
    '*::arg:->args'

  case \$state in
    command)
      _describe 'command' commands
      ;;
    args)
      case \$words[1] in
        update)
          _arguments '--channel[override the saved server update channel]:channel:(stable rc)' '--yes[skip confirmation]'
          ;;
        tunnel)
          if (( CURRENT == 2 )); then
            _describe 'tunnel command' tunnel_commands
          elif [[ \$words[2] == "profile" ]] && (( CURRENT == 3 )); then
            _describe 'profile action' profile_commands
          elif [[ \$words[2] == "completion" ]] && (( CURRENT == 3 )); then
            _values 'shell' bash zsh fish
          fi
          ;;
      esac
      ;;
  esac
}

compdef _pichamber pichamber
`;

const fishCompletion = () => {
  const line = (condition, rest) => `complete -c pichamber -n '${condition}' ${rest}`;
  const lines = (condition, flag, list) => Object.entries(list).map(([name, description]) => line(condition, `${flag(name)} -d '${description}'`));
  const argument = (name) => `-a '${name}'`;
  const option = (name) => `-l ${name}`;
  const tunnel = '__fish_seen_subcommand_from tunnel;';
  return [
    '# Fish completion for pichamber tunnel',
    '# Save to ~/.config/fish/completions/pichamber.fish',
    '',
    ...lines('__fish_use_subcommand', argument, COMMANDS),
    ...lines('__fish_seen_subcommand_from serve', option, {
      foreground: 'Run in foreground (for systemd/process managers)',
      'no-daemon': 'Run in foreground (alias for --foreground)',
    }),
    line('__fish_seen_subcommand_from update', "-l channel -a 'stable rc' -d 'Override the saved server update channel'"),
    '',
    ...lines(`${tunnel} and not __fish_seen_subcommand_from ${names(TUNNEL_COMMANDS)}`, argument, TUNNEL_COMMANDS),
    '',
    ...lines(`${tunnel} and __fish_seen_subcommand_from start`, option, TUNNEL_START_FLAGS),
    '',
  ].join('\n');
};

const COMPLETIONS = { bash: bashCompletion, zsh: zshCompletion, fish: fishCompletion };

/** The completion script for a shell, or null for one that has none. */
export function generateCompletionScript(shell) {
  const name = shell.trim().toLowerCase();
  return Object.hasOwn(COMPLETIONS, name) ? COMPLETIONS[name]() : null;
}
