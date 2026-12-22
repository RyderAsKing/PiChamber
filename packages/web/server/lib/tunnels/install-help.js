const DOWNLOAD_URL = 'https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflared/downloads/';
const PACKAGE_COMMANDS = {
  darwin: 'brew install cloudflared',
  win32: 'winget install --id Cloudflare.cloudflared',
};

export function getTunnelDependencyInstallInfo(platform) {
  const packageCommand = PACKAGE_COMMANDS[platform];
  const installCommand = packageCommand ?? `Download cloudflared from ${DOWNLOAD_URL}`;
  return {
    dependency: 'cloudflared',
    installCommand,
    message: `cloudflared is not installed. ${packageCommand ? `Install it with: ${packageCommand}` : installCommand}`,
  };
}
