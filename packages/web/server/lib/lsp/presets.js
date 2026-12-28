/**
 * Built-in language-server catalog.
 *
 * Every preset is a complete, valid server entry: the config store fills the
 * saved file from this list when no file exists yet, so a preset must satisfy
 * the same validation as user-written entries (enabled defaults to true and
 * env to an empty object). Extension keys are lowercase file extensions
 * without the dot; values are LSP language ids.
 */

const preset = ({ id, name, command, args = [], extensions, env = {} }) => Object.freeze({
  id,
  name,
  command,
  args: Object.freeze([...args]),
  extensions: Object.freeze({ ...extensions }),
  enabled: true,
  env: Object.freeze({ ...env }),
});

export const LSP_SERVER_PRESETS = Object.freeze([
  preset({
    id: 'typescript',
    name: 'TypeScript / JavaScript',
    command: 'typescript-language-server',
    args: ['--stdio'],
    extensions: {
      ts: 'typescript',
      tsx: 'typescriptreact',
      mts: 'typescript',
      cts: 'typescript',
      js: 'javascript',
      jsx: 'javascriptreact',
      mjs: 'javascript',
      cjs: 'javascript',
    },
  }),
  preset({
    id: 'python',
    name: 'Python',
    command: 'pyright-langserver',
    args: ['--stdio'],
    extensions: { py: 'python', pyi: 'python', pyw: 'python' },
  }),
  preset({
    id: 'go',
    name: 'Go',
    command: 'gopls',
    extensions: { go: 'go', mod: 'gomod', sum: 'gosum', work: 'gowork' },
  }),
  preset({
    id: 'rust',
    name: 'Rust',
    command: 'rust-analyzer',
    extensions: { rs: 'rust' },
  }),
  preset({
    id: 'c-cpp',
    name: 'C / C++',
    command: 'clangd',
    extensions: {
      c: 'c',
      h: 'c',
      cc: 'cpp',
      cpp: 'cpp',
      cxx: 'cpp',
      hh: 'cpp',
      hpp: 'cpp',
      hxx: 'cpp',
    },
  }),
  preset({
    id: 'bash',
    name: 'Bash / Shell',
    command: 'bash-language-server',
    args: ['start'],
    extensions: { sh: 'shellscript', bash: 'shellscript', zsh: 'shellscript' },
  }),
  preset({
    id: 'json',
    name: 'JSON',
    command: 'vscode-json-language-server',
    args: ['--stdio'],
    extensions: { json: 'json', jsonc: 'jsonc' },
  }),
  preset({
    id: 'css',
    name: 'CSS / SCSS / Less',
    command: 'vscode-css-language-server',
    args: ['--stdio'],
    extensions: { css: 'css', scss: 'scss', less: 'less' },
  }),
  preset({
    id: 'html',
    name: 'HTML',
    command: 'vscode-html-language-server',
    args: ['--stdio'],
    extensions: { html: 'html', htm: 'html' },
  }),
  preset({
    id: 'yaml',
    name: 'YAML',
    command: 'yaml-language-server',
    args: ['--stdio'],
    extensions: { yaml: 'yaml', yml: 'yaml' },
  }),
  preset({
    id: 'php',
    name: 'PHP',
    command: 'intelephense',
    args: ['--stdio'],
    extensions: { php: 'php' },
  }),
  preset({
    id: 'lua',
    name: 'Lua',
    command: 'lua-language-server',
    extensions: { lua: 'lua' },
  }),
]);
