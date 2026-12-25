import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const TARGET_FIELD_CODES = new Set(['f', 'F', 'u', 'U']);
const TERMINAL_APP_IDS = new Set(['terminal', 'iterm2', 'ghostty']);

const LINUX_CLI_BY_APP_ID = {
  vscode: 'code',
  cursor: 'cursor',
  vscodium: 'codium',
  windsurf: 'windsurf',
  zed: 'zed',
  'sublime-text': 'subl',
};

const uniqueStrings = (values) => [...new Set(
  values.map((value) => (typeof value === 'string' ? value.trim() : '')).filter(Boolean),
)];

/** `name` under every XDG data directory, the user's own first. */
const xdgDataDirs = (name, { env = process.env, homeDir = os.homedir() } = {}) => uniqueStrings([
  env.XDG_DATA_HOME?.trim() || path.join(homeDir, '.local', 'share'),
  ...(env.XDG_DATA_DIRS || '').split(':').filter(Boolean),
  '/usr/local/share',
  '/usr/share',
]).map((dir) => path.resolve(dir, name));

const desktopBoolean = (value) => String(value || '').trim().toLowerCase() === 'true';
const unescapeDesktopValue = (value) => String(value || '')
  .replace(/\\s/g, ' ')
  .replace(/\\n/g, '\n')
  .replace(/\\t/g, '\t')
  .replace(/\\r/g, '\r')
  .replace(/\\\\/g, '\\');
const normalizeComparable = (value) => String(value || '')
  .toLowerCase()
  .replace(/\.desktop$/i, '')
  .replace(/[^a-z0-9]+/g, ' ')
  .trim();
const normalizeCompactComparable = (value) => normalizeComparable(value).replace(/\s+/g, '');

const stripDesktopExecFieldCodes = (execValue) => String(execValue || '')
  .replace(/%%/g, '\^@')
  .replace(/%[fFuUdDnNickvm]/g, '')
  .replace(/%./g, '')
  .replace(/\^@/g, '%')
  .replace(/\s+/g, ' ')
  .trim();

export const linuxApplicationDirs = (options) => xdgDataDirs('applications', options);

const parseDesktopValues = (content) => {
  const values = new Map();
  let group = '';
  for (const rawLine of String(content || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    if (line.startsWith('[') && line.endsWith(']')) {
      group = line.slice(1, -1).trim();
      continue;
    }
    if (group !== 'Desktop Entry') continue;
    const separator = line.indexOf('=');
    if (separator <= 0) continue;
    const key = line.slice(0, separator).trim();
    if (!key || key.includes('[') || values.has(key)) continue;
    values.set(key, unescapeDesktopValue(line.slice(separator + 1)));
  }
  return values;
};

export const parseDesktopEntry = (content, filePath = '') => {
  const values = parseDesktopValues(content);
  if ((values.get('Type') || 'Application') !== 'Application') return null;
  if (desktopBoolean(values.get('NoDisplay')) || desktopBoolean(values.get('Hidden'))) return null;
  const name = String(values.get('Name') || '').trim();
  const rawExec = String(values.get('Exec') || '').trim();
  const exec = stripDesktopExecFieldCodes(rawExec);
  if (!name || !rawExec || !exec) return null;
  return {
    id: path.basename(filePath || '').replace(/\.desktop$/i, '') || name,
    name,
    exec,
    rawExec,
    icon: String(values.get('Icon') || '').trim() || null,
    categories: String(values.get('Categories') || '').split(';').map((entry) => entry.trim()).filter(Boolean),
    filePath,
  };
};

const collectDesktopFiles = async (dir) => {
  let entries;
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const files = [];
  for (const entry of entries) {
    const candidate = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...await collectDesktopFiles(candidate));
    } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.desktop')) {
      files.push(candidate);
    }
  }
  return files;
};

export const readLinuxDesktopEntries = async (options = {}) => {
  const dirs = options.applicationDirs || linuxApplicationDirs(options);
  const files = [];
  for (const dir of dirs) files.push(...await collectDesktopFiles(dir));
  const seen = new Set();
  const entries = [];
  for (const filePath of files) {
    try {
      const parsed = parseDesktopEntry(await fsp.readFile(filePath, 'utf8'), filePath);
      if (!parsed || seen.has(parsed.id)) continue;
      seen.add(parsed.id);
      entries.push(parsed);
    } catch {
    }
  }
  return entries.sort((left, right) => left.name.localeCompare(right.name));
};

const comparableForms = (values) => values
  .flatMap((value) => [normalizeComparable(value), normalizeCompactComparable(value)])
  // A name with no Latin letters normalizes to nothing, which would match every app.
  .filter(Boolean);

const desktopEntryMatchesApp = (entry, appName, appId = '') => {
  const haystacks = comparableForms([entry.name, entry.id, entry.exec]);
  return comparableForms([appName, appId])
    .some((needle) => haystacks.some((haystack) => haystack.includes(needle) || needle.includes(haystack)));
};

const parseExecCommand = (exec) => {
  const args = [];
  let current = '';
  let quote = null;
  let escaped = false;
  for (const char of String(exec || '')) {
    if (escaped) {
      current += char;
      escaped = false;
      continue;
    }
    if (char === '\\') {
      escaped = true;
      continue;
    }
    if (quote) {
      if (char === quote) quote = null;
      else current += char;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (/\s/.test(char)) {
      if (current) {
        args.push(current);
        current = '';
      }
      continue;
    }
    current += char;
  }
  if (escaped) current += '\\';
  if (current) args.push(current);
  return args;
};

export const buildCommandFromDesktopExec = (entry, targetPath) => {
  const tokens = parseExecCommand(entry?.rawExec || entry?.exec || '');
  if (tokens.length === 0) return null;
  let targetInserted = false;
  const args = [];
  for (const token of tokens.slice(1)) {
    let rendered = token.replace(/%([a-zA-Z%])/g, (_match, code) => {
      if (TARGET_FIELD_CODES.has(code)) {
        targetInserted = true;
        return targetPath;
      }
      if (code === 'c') return entry.name || '';
      if (code === 'k') return entry.filePath || '';
      if (code === '%') return '%';
      return '';
    });
    rendered = rendered.trim();
    if (rendered) args.push(rendered);
  }
  if (!targetInserted) args.push(targetPath);
  return { program: tokens[0], args };
};

const canAccess = (candidate, mode) => {
  try {
    fs.accessSync(candidate, mode);
    return true;
  } catch {
    return false;
  }
};

const commandExists = (program, env) => String(env.PATH || '').split(':').filter(Boolean)
  .some((dir) => canAccess(path.join(dir, program), fs.constants.X_OK));

const findEntry = (entries, appId, appName) => entries.find((entry) => desktopEntryMatchesApp(entry, appName, appId)) || null;

const isTerminalEmulatorEntry = (entry) => (
  entry.categories.some((category) => normalizeComparable(category) === 'terminalemulator')
);

/** Terminals tried after the chosen one, in order, when they are installed. */
const FALLBACK_TERMINALS = [
  ['gnome-terminal', (directory) => [`--working-directory=${directory}`]],
  ['konsole', (directory) => ['--workdir', directory]],
  ['xfce4-terminal', (directory) => [`--working-directory=${directory}`]],
  ['x-terminal-emulator', () => []],
];

export const buildLinuxOpenSpecs = ({ targetPath, appId, appName, targetKind = 'path', entries = [], env = process.env }) => {
  if (appId === 'finder') {
    return [{ kind: 'default', targetKind, targetPath }];
  }
  const specs = [];
  if (TERMINAL_APP_IDS.has(appId)) {
    const directory = targetKind === 'file' ? path.dirname(targetPath) : targetPath;
    const terminalEntry = appId === 'terminal'
      ? entries.find(isTerminalEmulatorEntry) || null
      : findEntry(entries, appId, appName);
    if (terminalEntry) {
      const spec = buildCommandFromDesktopExec(terminalEntry, directory);
      if (spec) specs.push(spec);
    }
    specs.push({ program: 'xdg-terminal-exec', args: ['--working-directory', directory] });
    for (const [program, argsFor] of FALLBACK_TERMINALS) {
      if (commandExists(program, env)) specs.push({ program, args: argsFor(directory) });
    }
    return specs;
  }
  const cli = LINUX_CLI_BY_APP_ID[appId];
  if (cli && commandExists(cli, env)) {
    specs.push({ program: cli, args: appId === 'zed' ? [targetPath] : ['-n', targetPath] });
  }
  const entry = findEntry(entries, appId, appName);
  if (entry) {
    const spec = buildCommandFromDesktopExec(entry, targetPath);
    if (spec) specs.push(spec);
  }
  return specs;
};

const FILE_MANAGER_FALLBACK_IDS = [
  'org.gnome.Nautilus',
  'org.xfce.thunar',
  'thunar',
  'nemo',
  'org.kde.dolphin',
  'dolphin',
  'pcmanfm',
  'caja',
  'nautilus',
  'xfce4-file-manager',
];

const FILE_MANAGER_ICON_FALLBACKS = [
  'system-file-manager',
  'org.xfce.thunar',
  'org.gnome.Nautilus',
  'folder',
];

// Mid-size first: these are drawn in small list rows.
const ICON_SIZES = [48, 32, 64, 24, 22, 16, 128, 256];

const ICON_CATEGORIES = ['apps', 'places', 'status', 'devices', 'mimetypes', 'legacy'];

const listThemeNames = (iconsRoot) => {
  let entries;
  try {
    entries = fs.readdirSync(iconsRoot, { withFileTypes: true });
  } catch {
    return [];
  }
  const themes = entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
  // The freedesktop fallback theme first, then whatever else is installed.
  return [...new Set([...themes.filter((theme) => theme === 'hicolor'), ...themes])];
};

const iconCandidates = function* (baseName, options) {
  const { homeDir = os.homedir() } = options;
  for (const iconsRoot of [...xdgDataDirs('icons', options), path.join(homeDir, '.icons')]) {
    for (const theme of listThemeNames(iconsRoot)) {
      for (const size of ICON_SIZES) {
        for (const sizeDir of [`${size}x${size}`, `${size}`]) {
          for (const category of ICON_CATEGORIES) yield path.join(iconsRoot, theme, sizeDir, category, `${baseName}.png`);
        }
      }
    }
  }
  for (const pixmapsDir of xdgDataDirs('pixmaps', options)) yield path.join(pixmapsDir, `${baseName}.png`);
};

/** The PNG file for a desktop entry's `Icon`, which is a path or a theme icon name. */
export const resolveLinuxIconFile = (icon, options = {}) => {
  if (path.isAbsolute(icon)) return /\.png$/i.test(icon) && canAccess(icon, fs.constants.R_OK) ? icon : null;
  const baseName = icon.replace(/\.(png|svg|xpm|ico)$/i, '');
  for (const candidate of iconCandidates(baseName, options)) {
    if (canAccess(candidate, fs.constants.R_OK)) return candidate;
  }
  return null;
};

const resolveDefaultLinuxFileManagerId = ({ env = process.env, execFileSyncImpl = execFileSync }) => {
  try {
    return String(execFileSyncImpl('xdg-mime', ['query', 'default', 'inode/directory'], {
      encoding: 'utf8',
      timeout: 1500,
      env,
    })).trim().replace(/\.desktop$/i, '');
  } catch {
    return '';
  }
};

export const findLinuxFileManagerEntry = (entries, options = {}) => {
  for (const id of [resolveDefaultLinuxFileManagerId(options), ...FILE_MANAGER_FALLBACK_IDS]) {
    const match = id && entries.find((entry) => normalizeComparable(entry.id) === normalizeComparable(id));
    if (match) return match;
  }
  return entries.find(({ categories }) => categories.includes('FileManager') || categories.includes('FileTools')) || null;
};

const readIconDataUrl = (iconNames, options) => {
  for (const iconName of uniqueStrings(iconNames)) {
    const filePath = resolveLinuxIconFile(iconName, options);
    if (!filePath) continue;
    try {
      return `data:image/png;base64,${fs.readFileSync(filePath).toString('base64')}`;
    } catch {
    }
  }
  return null;
};

const FILE_MANAGER_NAMES = new Set(['finder', 'file manager', 'file explorer']);

const linuxAppIdForName = (name) => Object.keys(LINUX_CLI_BY_APP_ID)
  .find((appId) => normalizeCompactComparable(name).includes(LINUX_CLI_BY_APP_ID[appId])) || '';

/** The requested apps that are installed, each with its icon when there is a PNG. */
export const buildLinuxInstalledApps = async (names, options = {}) => {
  const entries = options.entries || await readLinuxDesktopEntries(options);
  const env = options.env || process.env;
  const installed = [];
  for (const name of names) {
    const normalized = normalizeComparable(name);
    let icons;
    if (FILE_MANAGER_NAMES.has(normalized)) {
      icons = [findLinuxFileManagerEntry(entries, options)?.icon, ...FILE_MANAGER_ICON_FALLBACKS];
    } else if (normalized === 'terminal') {
      const entry = entries.find(isTerminalEmulatorEntry) || findEntry(entries, 'ghostty', 'Ghostty');
      icons = [entry?.icon, 'utilities-terminal', 'org.gnome.Terminal', 'terminal'];
    } else {
      const appId = linuxAppIdForName(name);
      const entry = findEntry(entries, appId, name);
      if (!entry && !(appId && commandExists(LINUX_CLI_BY_APP_ID[appId], env))) continue;
      icons = [entry?.icon];
    }
    installed.push({ name, iconDataUrl: readIconDataUrl(icons, options) });
  }
  return installed;
};
