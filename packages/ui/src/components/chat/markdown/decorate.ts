import { copyTextToClipboard } from '@/lib/clipboard';
import { saveOrShareFile } from '@/lib/nativeFileSave';
import { getExternalFaviconUrl, isExternalHttpUrl, isLoopbackHttpUrl } from '@/lib/url';
import { ensureOfflineModeResolved, getKnownOfflineMode, subscribeOfflineMode } from '@/lib/system-info';
import { dropdownMenuItemClass, dropdownMenuPopupClass } from '@/components/ui/dropdown-menu.styles';
import type { IconName } from '@/components/icon/icons';
import { getMermaidViewerController } from './mermaidViewer';

// ---------------------------------------------------------------------------
// Shared decoration context
// ---------------------------------------------------------------------------

export type MermaidRender = { svg?: string };

export type DecorateContext = {
  /** Copy and Download on diagrams. */
  mermaidExport: boolean;
  deferCodeLineNumberSync?: boolean;
  // Renders a mermaid block source to svg using current theme colors.
  renderMermaid: (source: string) => MermaidRender;
  onPreviewLoopback?: (url: string) => void;
};

// Reference the app's icon sprite (injected into <body> by the shared Icon
// component) so DOM-built controls use the same themed icons as the rest of
// the app. Sprite symbols are registered under `#oc-<name>`.
const spriteIcon = (name: IconName): string =>
  `<svg class="remixicon size-3.5" viewBox="0 0 24 24" aria-hidden="true"><use href="#oc-${name}"></use></svg>`;

const ICONS = {
  copy: spriteIcon('file-copy'),
  check: spriteIcon('check'),
  download: spriteIcon('download'),
  zoomIn: spriteIcon('add'),
  zoomOut: spriteIcon('subtract'),
  fit: spriteIcon('refresh'),
  preview: spriteIcon('global'),
} as const;

const ICON_BTN_CLASS =
  'p-1 rounded hover:bg-interactive-hover/60 text-muted-foreground hover:text-foreground transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--interactive-focus-ring)]';

const setIconHtml = (el: Element, html: string): void => {
  el.innerHTML = html;
};

const makeIconButton = (icon: keyof typeof ICONS, title: string, slot: string): HTMLButtonElement => {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = ICON_BTN_CLASS;
  button.setAttribute('data-md-action', slot);
  button.setAttribute('title', title);
  button.setAttribute('aria-label', title);
  setIconHtml(button, ICONS[icon]);
  return button;
};

const applyCodeBlockWrapState = (wrapper: HTMLElement): void => {
  const body = wrapper.querySelector<HTMLElement>('[data-md-code-body]');
  const pre = wrapper.querySelector<HTMLElement>('pre');
  const code = wrapper.querySelector<HTMLElement>('pre code');
  const lineContents = wrapper.querySelectorAll<HTMLElement>('[data-md-code-line-content]');
  wrapper.setAttribute('data-code-wrap', 'true');
  body?.classList.remove('overflow-x-auto');
  body?.classList.add('overflow-x-hidden');
  pre?.classList.add('whitespace-pre-wrap', 'break-words');
  code?.classList.add('whitespace-pre-wrap', 'break-words');
  if (pre) {
    pre.style.whiteSpace = 'pre-wrap';
    pre.style.overflowWrap = 'anywhere';
  }
  if (code) {
    code.style.whiteSpace = 'pre-wrap';
    code.style.overflowWrap = 'anywhere';
  }
  for (const lineContent of Array.from(lineContents)) {
    lineContent.style.whiteSpace = 'pre-wrap';
    lineContent.style.overflowWrap = 'anywhere';
  }
};

const layoutCodeLines = (pre: HTMLPreElement): void => {
  const code = pre.querySelector<HTMLElement>(':scope > code');
  if (!code || code.hasAttribute('data-md-code-lines')) return;

  const text = code.textContent ?? '';
  const hasTrailingNewline = text.endsWith('\n');
  const lines = hasTrailingNewline ? text.slice(0, -1).split('\n') : text.split('\n');
  const sourceLines = lines.length > 0 ? lines : [''];
  const highlightedLines = Array.from(code.children).filter((child) => child.classList.contains('line'));
  if (
    hasTrailingNewline
    && highlightedLines.length === sourceLines.length + 1
    && highlightedLines.at(-1)?.textContent === ''
  ) {
    highlightedLines.pop();
  }
  const preserveHighlighting = highlightedLines.length === sourceLines.length;
  const fragment = document.createDocumentFragment();

  sourceLines.forEach((sourceLine, index) => {
    const row = document.createElement('span');
    row.setAttribute('data-md-code-line', '');

    const number = document.createElement('span');
    number.setAttribute('data-md-code-line-number', '');
    number.setAttribute('aria-hidden', 'true');
    number.textContent = String(index + 1);

    const content = document.createElement('span');
    content.setAttribute('data-md-code-line-content', '');
    if (preserveHighlighting) {
      const highlightedLine = highlightedLines[index];
      if (highlightedLine) content.append(...Array.from(highlightedLine.childNodes));
    } else {
      content.textContent = sourceLine;
    }

    row.append(number, content);
    fragment.appendChild(row);
    if (index < sourceLines.length - 1 || hasTrailingNewline) {
      const lineBreak = document.createElement('span');
      lineBreak.setAttribute('data-md-code-line-break', '');
      lineBreak.textContent = '\n';
      fragment.appendChild(lineBreak);
    }
  });

  code.replaceChildren(fragment);
  code.setAttribute('data-md-code-lines', '');
  code.toggleAttribute('data-md-code-trailing-newline', hasTrailingNewline);
};

const getMarkdownCodeText = (code: HTMLElement): string => {
  const lineContents = Array.from(code.querySelectorAll<HTMLElement>('[data-md-code-line-content]'));
  if (lineContents.length === 0) return code.textContent ?? '';
  const text = lineContents.map((line) => line.textContent ?? '').join('\n');
  return code.hasAttribute('data-md-code-trailing-newline') ? `${text}\n` : text;
};

export const applyMarkdownCodeBlockWrapState = (root: HTMLElement): void => {
  const wrappers = root.querySelectorAll<HTMLElement>('[data-component="markdown-code"]');
  for (const wrapper of Array.from(wrappers)) {
    const pre = wrapper.querySelector<HTMLPreElement>('pre');
    if (pre) layoutCodeLines(pre);
    applyCodeBlockWrapState(wrapper);
  }
};

const flashCopied = (button: HTMLButtonElement, copiedTitle: string, restore: keyof typeof ICONS, restoreTitle: string): void => {
  setIconHtml(button, ICONS.check);
  button.setAttribute('title', copiedTitle);
  button.setAttribute('aria-label', copiedTitle);
  window.setTimeout(() => {
    setIconHtml(button, ICONS[restore]);
    button.setAttribute('title', restoreTitle);
    button.setAttribute('aria-label', restoreTitle);
  }, 2000);
};

// ---------------------------------------------------------------------------
// Code blocks: inline-code marker + copy button wrapper
// ---------------------------------------------------------------------------

const decorateInlineCode = (root: HTMLElement): void => {
  const inline = root.querySelectorAll<HTMLElement>(':not(pre) > code');
  for (const code of Array.from(inline)) {
    if (code.getAttribute('data-markdown') !== 'inline-code') {
      code.setAttribute('data-markdown', 'inline-code');
    }
  }
};

const decorateCodeBlocks = (root: HTMLElement, ctx: DecorateContext): void => {
  const blocks = root.querySelectorAll<HTMLPreElement>('pre');
  for (const pre of Array.from(blocks)) {
    // Skip mermaid placeholders (handled separately).
    if (pre.querySelector('code.language-mermaid')) continue;
    const parent = pre.parentElement;
    if (!parent) continue;
    // Already wrapped (idempotent across morphdom passes).
    if (parent.closest('[data-component="markdown-code"]')) continue;

    // `data-md-lang` is stamped by the async highlight pass; on the synchronous
    // first paint it isn't set yet, so fall back to the `language-*` class marked
    // emits — keeps the card header label stable instead of flashing 'text'.
    const classLang = pre.querySelector('code')?.className.match(/language-([\w+#.-]+)/)?.[1];
    const language = pre.getAttribute('data-md-lang') ?? classLang ?? 'text';

    const wrapper = document.createElement('div');
    wrapper.setAttribute('data-component', 'markdown-code');
    wrapper.className =
      'my-4 group overflow-hidden rounded-2xl border border-border/80 bg-[var(--surface-elevated)]';

    const header = document.createElement('div');
    header.className = 'flex items-center justify-between border-b border-border/70 px-3 py-1.5';
    const langLabel = document.createElement('span');
    langLabel.className = 'font-mono text-[13px] text-muted-foreground';
    langLabel.textContent = language;
    const copyBtn = makeIconButton('copy', 'Copy code', 'copy-code');
    header.appendChild(langLabel);
    const actions = document.createElement('div');
    actions.className = 'flex items-center gap-1';
    actions.setAttribute('data-md-code-actions', '');
    actions.appendChild(copyBtn);
    header.appendChild(actions);

    const body = document.createElement('div');
    body.setAttribute('data-md-code-body', '');
    body.className = 'px-3 py-2.5 overflow-x-auto';

    parent.replaceChild(wrapper, pre);
    pre.style.margin = '0';
    pre.style.background = 'transparent';
    pre.classList.add('min-w-0', 'w-full', 'flex-1');
    if (!ctx.deferCodeLineNumberSync) layoutCodeLines(pre);
    body.appendChild(pre);
    wrapper.appendChild(header);
    wrapper.appendChild(body);
    applyCodeBlockWrapState(wrapper);
  }
};

// ---------------------------------------------------------------------------
// Tables: wrapper + copy/download toolbars
// ---------------------------------------------------------------------------

const extractTableData = (table: HTMLTableElement): { headers: string[]; rows: string[][] } => {
  const headers: string[] = [];
  const rows: string[][] = [];
  const headerCells = table.querySelectorAll('thead th');
  for (const cell of Array.from(headerCells)) headers.push((cell.textContent ?? '').trim());
  const bodyRows = table.querySelectorAll('tbody tr');
  for (const row of Array.from(bodyRows)) {
    const cells = Array.from(row.querySelectorAll('td')).map((c) => (c.textContent ?? '').trim());
    if (cells.length > 0) rows.push(cells);
  }
  return { headers, rows };
};

const escapeCsv = (value: string): string =>
  /[",\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;

const tableToCSV = ({ headers, rows }: { headers: string[]; rows: string[][] }): string =>
  [headers, ...rows].map((row) => row.map(escapeCsv).join(',')).join('\n');

const tableToTSV = ({ headers, rows }: { headers: string[]; rows: string[][] }): string =>
  [headers, ...rows].map((row) => row.join('\t')).join('\n');

const tableToMarkdown = ({ headers, rows }: { headers: string[]; rows: string[][] }): string => {
  const line = (cells: string[]) => `| ${cells.map((cell) => cell.replace(/\|/g, '\\|')).join(' | ')} |`;
  const head = line(headers);
  const sep = line(headers.map(() => '---'));
  const body = rows.map(line).join('\n');
  return `${head}\n${sep}\n${body}`;
};

const buildTableMenu = (action: string, items: Array<{ key: string; label: string }>): HTMLDivElement => {
  const menu = document.createElement('div');
  // Match the app's DropdownMenu look (same class tokens + surface colors).
  menu.className = `absolute top-full right-0 mt-1 hidden ${dropdownMenuPopupClass}`;
  menu.style.backgroundColor = 'var(--surface-elevated)';
  menu.style.color = 'var(--surface-elevated-foreground)';
  menu.setAttribute('data-md-menu', action);
  for (const item of items) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = `w-full text-left ${dropdownMenuItemClass}`;
    button.setAttribute('data-md-action', `${action}-${item.key}`);
    button.textContent = item.label;
    menu.appendChild(button);
  }
  return menu;
};

const decorateTables = (root: HTMLElement): void => {
  const tables = root.querySelectorAll<HTMLTableElement>('table');
  for (const table of Array.from(tables)) {
    const existing = table.closest('[data-markdown="table-wrapper"]');
    if (existing) continue;

    const wrapper = document.createElement('div');
    wrapper.className = 'group my-4 flex flex-col space-y-2';
    wrapper.setAttribute('data-markdown', 'table-wrapper');

    const toolbar = document.createElement('div');
    toolbar.className = 'flex items-center justify-end gap-1';

    const copyGroup = document.createElement('div');
    copyGroup.className = 'relative';
    copyGroup.appendChild(makeIconButton('copy', 'Copy table', 'table-copy-toggle'));
    copyGroup.appendChild(buildTableMenu('table-copy', [
      { key: 'csv', label: 'CSV' },
      { key: 'tsv', label: 'TSV' },
      { key: 'markdown', label: 'Markdown' },
    ]));

    const downloadGroup = document.createElement('div');
    downloadGroup.className = 'relative';
    downloadGroup.appendChild(makeIconButton('download', 'Download table', 'table-download-toggle'));
    downloadGroup.appendChild(buildTableMenu('table-download', [
      { key: 'csv', label: 'CSV' },
      { key: 'markdown', label: 'Markdown' },
    ]));

    toolbar.appendChild(copyGroup);
    toolbar.appendChild(downloadGroup);

    const scroll = document.createElement('div');
    scroll.className = 'overflow-x-auto rounded-lg border border-border/80 bg-[var(--surface-elevated)]';

    const parent = table.parentElement;
    if (!parent) continue;
    parent.replaceChild(wrapper, table);
    table.setAttribute('data-markdown', 'table');
    table.classList.add('w-full', 'border-collapse', 'text-sm');

    for (const tr of Array.from(table.querySelectorAll('tr'))) {
      tr.classList.add('border-b', 'border-border/60');
    }
    const lastBodyRow = table.querySelector('tbody tr:last-child');
    lastBodyRow?.classList.remove('border-b');
    lastBodyRow?.classList.add('border-0');
    for (const th of Array.from(table.querySelectorAll('th'))) {
      th.classList.add('border-r', 'border-border/60', 'px-4', 'py-2.5', 'text-left', 'align-middle', 'font-semibold', 'text-foreground', 'last:border-r-0');
    }
    for (const td of Array.from(table.querySelectorAll('td'))) {
      td.classList.add('border-r', 'border-border/60', 'px-4', 'py-2.5', 'align-middle', 'text-foreground', 'last:border-r-0');
    }

    scroll.appendChild(table);
    wrapper.appendChild(toolbar);
    wrapper.appendChild(scroll);
  }
};

// ---------------------------------------------------------------------------
// Mermaid: replace ```mermaid code fences with rendered diagram blocks
// ---------------------------------------------------------------------------

const decorateMermaid = (root: HTMLElement, ctx: DecorateContext): void => {
  const codes = root.querySelectorAll<HTMLElement>('pre > code.language-mermaid');
  for (const code of Array.from(codes)) {
    const pre = code.parentElement as HTMLPreElement | null;
    if (!pre) continue;
    const source = (code.textContent ?? '').replace(/\s+$/, '');
    const rendered = ctx.renderMermaid(source);

    const block = document.createElement('div');
    block.setAttribute('data-markdown', 'mermaid-block');
    block.setAttribute('data-md-source', source);
    block.className = 'group relative';

    const scroll = document.createElement('div');
    scroll.setAttribute('data-markdown', 'mermaid-scroll');

    const toolbar = document.createElement('div');
    toolbar.setAttribute('data-markdown', 'mermaid-toolbar');
    toolbar.className = 'absolute top-1 right-2 flex items-center gap-1 opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 transition-opacity';

    if (rendered.svg) {
      block.setAttribute('data-mermaid-render', 'svg');
      const viewport = document.createElement('div');
      viewport.setAttribute('data-markdown', 'mermaid-viewport');
      const svgHost = document.createElement('div');
      svgHost.setAttribute('data-markdown', 'mermaid');
      svgHost.setAttribute('data-md-original-svg', rendered.svg);
      svgHost.innerHTML = rendered.svg;
      viewport.appendChild(svgHost);
      scroll.appendChild(viewport);
      toolbar.appendChild(makeIconButton('zoomIn', 'Zoom in', 'mermaid-zoom-in'));
      toolbar.appendChild(makeIconButton('zoomOut', 'Zoom out', 'mermaid-zoom-out'));
      toolbar.appendChild(makeIconButton('fit', 'Reset view', 'mermaid-fit'));
      if (ctx.mermaidExport) {
        const copy = makeIconButton('copy', 'Copy source', 'mermaid-copy');
        copy.setAttribute('data-md-source', source);
        toolbar.appendChild(copy);
      }
      if (ctx.mermaidExport) {
        const download = makeIconButton('download', 'Download SVG', 'mermaid-download');
        download.setAttribute('data-md-svg', '1');
        toolbar.appendChild(download);
      }
    } else {
      block.setAttribute('data-mermaid-render', 'svg');
      const fallbackPre = document.createElement('pre');
      fallbackPre.setAttribute('data-markdown', 'mermaid-ascii');
      fallbackPre.textContent = source;
      scroll.appendChild(fallbackPre);
      if (ctx.mermaidExport) {
        const copy = makeIconButton('copy', 'Copy source', 'mermaid-copy');
        copy.setAttribute('data-md-source', source);
        toolbar.appendChild(copy);
      }
    }

    block.appendChild(scroll);
    block.appendChild(toolbar);

    const host = pre.parentElement;
    if (!host) continue;
    host.replaceChild(block, pre);
  }
};

// ---------------------------------------------------------------------------
// External links: favicon + loopback preview button
// ---------------------------------------------------------------------------

const applyLinkFavicon = (anchor: HTMLAnchorElement, offlineMode: boolean | null): void => {
  const state = anchor.getAttribute('data-md-link-favicon');
  if (state === 'done') return;
  const href = anchor.getAttribute('href') ?? '';
  if (!isExternalHttpUrl(href)) return;
  if (offlineMode === null) {
    anchor.setAttribute('data-md-link-favicon', 'pending');
    return;
  }
  if (offlineMode) {
    anchor.setAttribute('data-md-link-favicon', 'skipped-offline');
    return;
  }
  anchor.setAttribute('data-md-link-favicon', 'done');
  const faviconUrl = getExternalFaviconUrl(href);
  if (!faviconUrl || anchor.previousElementSibling?.hasAttribute('data-md-link-favicon-wrap')) return;
  const favWrap = document.createElement('span');
  favWrap.setAttribute('data-md-link-favicon-wrap', 'true');
  favWrap.className =
    'mr-1 inline-flex size-[18px] items-center justify-center rounded border border-[var(--border)] bg-[var(--interactive-hover)] align-middle';
  const img = document.createElement('img');
  img.src = faviconUrl;
  img.alt = '';
  img.setAttribute('aria-hidden', 'true');
  img.loading = 'lazy';
  img.decoding = 'async';
  img.className = 'size-3.5 rounded-sm';
  img.addEventListener('error', () => favWrap.remove(), { once: true });
  favWrap.appendChild(img);
  anchor.parentNode?.insertBefore(favWrap, anchor);
};

const decoratePendingLinkFavicons = (root: HTMLElement): void => {
  const offlineMode = getKnownOfflineMode();
  if (offlineMode === null) return;
  const selector = offlineMode
    ? 'a[data-md-link-favicon="pending"]'
    : 'a[data-md-link-favicon="pending"], a[data-md-link-favicon="skipped-offline"]';
  const anchors = root.querySelectorAll<HTMLAnchorElement>(selector);
  for (const anchor of Array.from(anchors)) {
    applyLinkFavicon(anchor, offlineMode);
  }
};

const decorateLinks = (root: HTMLElement, ctx: DecorateContext): void => {
  const anchors = root.querySelectorAll<HTMLAnchorElement>('a[href]');
  let offlineMode: boolean | null | undefined;
  for (const anchor of Array.from(anchors)) {
    const href = anchor.getAttribute('href') ?? '';
    if (!isExternalHttpUrl(href)) continue;

    if (anchor.getAttribute('data-md-link-favicon') !== 'done') {
      if (offlineMode === undefined) {
        offlineMode = getKnownOfflineMode();
        if (offlineMode === null) ensureOfflineModeResolved();
      }
      applyLinkFavicon(anchor, offlineMode);
    }

    if (ctx.onPreviewLoopback && isLoopbackHttpUrl(href) && anchor.getAttribute('data-md-link-preview') !== 'true') {
      anchor.setAttribute('data-md-link-preview', 'true');
      const preview = document.createElement('button');
      preview.type = 'button';
      preview.className = `ml-1 align-middle ${ICON_BTN_CLASS}`;
      preview.setAttribute('data-md-action', 'preview-loopback');
      preview.setAttribute('data-md-url', href);
      preview.setAttribute('title', 'Open preview pane');
      preview.setAttribute('aria-label', 'Preview');
      setIconHtml(preview, ICONS.preview);
      anchor.parentNode?.insertBefore(preview, anchor.nextSibling);
    }
  }
};

/** Run all idempotent DOM decoration passes over freshly-rendered markdown. */
export const decorateMarkdown = (root: HTMLElement, ctx: DecorateContext): void => {
  decorateInlineCode(root);
  decorateMermaid(root, ctx);
  decorateCodeBlocks(root, ctx);
  decorateTables(root);
  decorateLinks(root, ctx);
};

// ---------------------------------------------------------------------------
// Delegated interactions (copy/download/menus/preview)
// ---------------------------------------------------------------------------

const downloadBlob = (filename: string, content: string, mime: string): void => {
  saveOrShareFile({
    filename,
    mimeType: mime,
    data: content,
  }).catch((error) => console.warn('[markdown] Download failed', error));
};

const closeAllMenus = (container: HTMLElement): void => {
  for (const menu of Array.from(container.querySelectorAll<HTMLElement>('[data-md-menu]'))) {
    menu.classList.add('hidden');
  }
};

/**
 * Attach a single delegated click listener for all in-markdown actions: code
 * copy, table copy/download menus, mermaid copy/download, loopback preview.
 * Returns a cleanup function.
 */
export const attachMarkdownInteractions = (
  container: HTMLElement,
  ctx: DecorateContext,
): (() => void) => {
  const handleClick = (event: MouseEvent) => {
    const target = event.target;
    if (!(target instanceof Element)) return;

    const actionEl = target.closest<HTMLElement>('[data-md-action]');
    if (!actionEl) {
      closeAllMenus(container);
      return;
    }
    const action = actionEl.getAttribute('data-md-action') ?? '';

    // Copy code
    if (action === 'copy-code') {
      const code = actionEl.closest('[data-component="markdown-code"]')?.querySelector('code');
      const text = code ? getMarkdownCodeText(code) : '';
      if (text) void copyTextToClipboard(text).then(() => flashCopied(actionEl as HTMLButtonElement, 'Copied', 'copy', 'Copy code'));
      return;
    }

    // Toggle table menus
    if (action === 'table-copy-toggle' || action === 'table-download-toggle') {
      event.preventDefault();
      const menu = actionEl.parentElement?.querySelector<HTMLElement>('[data-md-menu]') ?? null;
      const willOpen = menu?.classList.contains('hidden') ?? false;
      closeAllMenus(container);
      if (menu && willOpen) menu.classList.remove('hidden');
      return;
    }

    // Table copy formats
    if (action.startsWith('table-copy-')) {
      const format = action.replace('table-copy-', '');
      const table = actionEl.closest('[data-markdown="table-wrapper"]')?.querySelector('table');
      if (table instanceof HTMLTableElement) {
        const data = extractTableData(table);
        const content = format === 'csv' ? tableToCSV(data) : format === 'tsv' ? tableToTSV(data) : tableToMarkdown(data);
        void copyTextToClipboard(content);
      }
      closeAllMenus(container);
      return;
    }

    // Table download formats
    if (action.startsWith('table-download-')) {
      const format = action.replace('table-download-', '');
      const table = actionEl.closest('[data-markdown="table-wrapper"]')?.querySelector('table');
      if (table instanceof HTMLTableElement) {
        const data = extractTableData(table);
        const content = format === 'csv' ? tableToCSV(data) : tableToMarkdown(data);
        downloadBlob(format === 'csv' ? 'table.csv' : 'table.md', content, format === 'csv' ? 'text/csv' : 'text/markdown');
      }
      closeAllMenus(container);
      return;
    }

    // Mermaid copy source
    if (action === 'mermaid-copy') {
      const source = actionEl.getAttribute('data-md-source') ?? '';
      if (source) void copyTextToClipboard(source).then(() => flashCopied(actionEl as HTMLButtonElement, 'Copied', 'copy', 'Copy source'));
      return;
    }

    // Mermaid local pan/zoom controls
    if (action === 'mermaid-zoom-in' || action === 'mermaid-zoom-out' || action === 'mermaid-fit') {
      event.preventDefault();
      const block = actionEl.closest('[data-markdown="mermaid-block"]');
      const controller = getMermaidViewerController(block);
      if (action === 'mermaid-zoom-in') {
        controller?.zoomIn();
      } else if (action === 'mermaid-zoom-out') {
        controller?.zoomOut();
      } else {
        controller?.fit();
      }
      return;
    }

    // Mermaid download svg
    if (action === 'mermaid-download') {
      const svgHost = actionEl.closest('[data-markdown="mermaid-block"]')?.querySelector('[data-markdown="mermaid"]');
      const svg = svgHost?.getAttribute('data-md-original-svg') ?? svgHost?.innerHTML ?? '';
      if (svg) downloadBlob('diagram.svg', svg, 'image/svg+xml;charset=utf-8');
      return;
    }

    // Loopback preview
    if (action === 'preview-loopback') {
      event.preventDefault();
      const url = actionEl.getAttribute('data-md-url') ?? '';
      if (url) ctx.onPreviewLoopback?.(url);
      return;
    }
  };

  decoratePendingLinkFavicons(container);
  const unsubscribeOffline = subscribeOfflineMode(() => {
    decoratePendingLinkFavicons(container);
  });
  container.addEventListener('click', handleClick);
  return () => {
    unsubscribeOffline();
    container.removeEventListener('click', handleClick);
  };
};
