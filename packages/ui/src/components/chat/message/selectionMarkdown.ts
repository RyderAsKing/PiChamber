type SelectionElement = {
  type: 'element';
  tag: string;
  className: string;
  href: string;
  component: string;
  markdownLanguage: string;
  isMarkdownBlock: boolean;
  isCodeLines: boolean;
  isChecked: boolean;
  /** The number of an ordered list's first item. */
  start: number;
  children: SelectionNode[];
};
type SelectionNode = { type: 'text'; value: string } | SelectionElement;

const TABLE_TAGS = new Set(['table', 'thead', 'tbody', 'tr']);
const BLOCK_TAGS = new Set([
  'address', 'article', 'aside', 'blockquote', 'dd', 'div', 'dl', 'dt',
  'fieldset', 'figcaption', 'figure', 'footer', 'form', 'h1', 'h2', 'h3',
  'h4', 'h5', 'h6', 'header', 'hr', 'li', 'main', 'nav', 'ol', 'p', 'pre',
  'section', 'ul', ...TABLE_TAGS,
]);

const normalizeLineBreaks = (value: string): string => value.replace(/\r\n?/g, '\n');
export const trimSelectionValue = (value: string): string => normalizeLineBreaks(value).trim();

const getCodeLanguageFromClassName = (className: string): string => {
  return (className.match(/language-([\w+#.-]+)/)?.[1] || '').trim();
};

const getBlockCodeLanguage = (code: HTMLElement): string => {
  return code.closest('pre')?.getAttribute('data-md-lang')
    || getCodeLanguageFromClassName(code.className);
};

const describeElement = (element: Element, children: SelectionNode[]): SelectionElement => ({
  type: 'element',
  tag: element.tagName.toLowerCase(),
  className: element.getAttribute('class') || '',
  href: element.getAttribute('href') || '',
  component: element.getAttribute('data-component') || '',
  markdownLanguage: element.getAttribute('data-md-lang') || '',
  isMarkdownBlock: element.hasAttribute('data-md-block'),
  isCodeLines: element.hasAttribute('data-md-code-lines'),
  isChecked: (element as HTMLInputElement).checked === true,
  start: Number(element.getAttribute('start') ?? 1),
  children,
});

const toSelectionNodes = (parent: Node): SelectionNode[] => Array.from(parent.childNodes).flatMap((node): SelectionNode[] => {
  if (node.nodeType === 3) return [{ type: 'text', value: node.textContent || '' }];
  if (node.nodeType !== 1) return [];
  const element = node as Element;
  // The chat adds line numbers and a table's Copy and Download menus; they are not part of the text.
  if (element.hasAttribute('data-md-code-line-number') || element.hasAttribute('data-md-menu')) return [];
  return [describeElement(element, toSelectionNodes(element))];
});

const getSelectionText = (node: SelectionNode): string => {
  return node.type === 'text'
    ? node.value
    : node.children.map((child) => getSelectionText(child)).join('');
};

const findElement = (node: SelectionNode, predicate: (element: SelectionElement) => boolean): SelectionElement | null => {
  if (node.type === 'text') return null;
  if (predicate(node)) return node;
  for (const child of node.children) {
    const match = findElement(child, predicate);
    if (match) return match;
  }
  return null;
};

export const formatCodeSelectionMarkdown = (code: string, language = ''): string => {
  const normalizedCode = normalizeLineBreaks(code).replace(/\n$/, '');
  const longestBacktickRun = Math.max(0, ...Array.from(normalizedCode.matchAll(/`+/g), (match) => match[0].length));
  const fence = '`'.repeat(Math.max(3, longestBacktickRun + 1));
  return `${fence}${language}\n${normalizedCode}\n${fence}`;
};

/** A formula as it was written. It is drawn twice, and the source is the only text right under its `<math>`. */
const renderMath = (formula: SelectionElement): string => {
  const drawn = findElement(formula, (element) => element.tag === 'math');
  const source = drawn?.children.map((child) => (child.type === 'text' ? child.value : '')).join('').trim();
  if (!source) return getSelectionText(formula);
  return formula.className.includes('katex-display') ? `\\[${source}\\]` : `\\(${source}\\)`;
};

const renderInlineMarkdownNode = (node: SelectionNode): string => {
  if (node.type === 'text') return node.value.replace(/\s+/g, ' ');
  if (node.tag === 'br') return '\n';
  if (node.tag === 'input') return node.isChecked ? '[x]' : '[ ]';
  if (/\bkatex\b/.test(node.className)) return renderMath(node);

  const children = node.children.map((child) => renderInlineMarkdownNode(child)).join('').replace(/\s+/g, ' ');
  const childText = children.trim();
  // Spaces at the edges separate this from its neighbours, so they go outside the marks.
  const spaced = (markdown: string): string => (
    `${children.startsWith(' ') ? ' ' : ''}${markdown}${childText && children.endsWith(' ') ? ' ' : ''}`
  );

  if (!childText) return spaced('');
  if (node.tag === 'strong' || node.tag === 'b') return spaced(`**${childText}**`);
  if (node.tag === 'em' || node.tag === 'i') return spaced(`*${childText}*`);
  if (node.tag === 'del' || node.tag === 's') return spaced(`~~${childText}~~`);
  if (node.tag === 'code') return spaced(`\`${childText.replace(/`/g, '\\`')}\``);
  if (node.tag === 'a' && node.href) return spaced(`[${childText}](${node.href})`);
  return children;
};

const isInlineSelectionNode = (node: SelectionNode): boolean => {
  if (node.type === 'text') return true;
  return !node.isMarkdownBlock && !node.isCodeLines && node.component !== 'markdown-code' && !BLOCK_TAGS.has(node.tag)
    && node.children.every(isInlineSelectionNode);
};

/** Each block of the nodes. Text and marks that stand side by side are one block. */
const renderBlocks = (nodes: SelectionNode[]): string[] => {
  const blocks: string[] = [];
  let line: SelectionNode[] = [];
  const endLine = () => {
    blocks.push(trimSelectionValue(line.map(renderInlineMarkdownNode).join('')));
    line = [];
  };
  for (const node of nodes) {
    if (node.type === 'text' || isInlineSelectionNode(node)) {
      line.push(node);
      continue;
    }
    endLine();
    blocks.push(renderBlockMarkdownNode(node));
  }
  endLine();
  return blocks.filter(Boolean);
};

const renderListMarkdown = (list: SelectionElement): string => {
  const items = list.children.filter((child) => child.type === 'element' && child.tag === 'li') as SelectionElement[];
  return items.map((item, index) => {
    const marker = list.tag === 'ol' ? `${list.start + index}. ` : '- ';
    const body = renderBlocks(item.children).reduce((text, block) => (
      // A list right under its item keeps the item's lines together.
      !text ? block : `${text}${/^(?:- |\d+\. )/.test(block) ? '\n' : '\n\n'}${block}`
    ), '');
    return body && marker + body.replace(/\n(?!\n|$)/g, `\n${' '.repeat(marker.length)}`);
  }).filter(Boolean).join('\n');
};

const renderTableMarkdown = (table: SelectionElement): string => {
  const rowsOf = (node: SelectionNode): SelectionElement[] => {
    if (node.type === 'text') return [];
    return node.tag === 'tr' ? [node] : node.children.flatMap(rowsOf);
  };
  const rows = rowsOf(table).map((row) => row.children
    .filter((cell) => cell.type === 'element')
    .map((cell) => renderInlineMarkdownNode(cell).trim().replace(/\s+/g, ' ').replace(/\|/g, '\\|')));
  const width = Math.max(0, ...rows.map((cells) => cells.length));
  if (width === 0) return '';
  const lines = rows.map((cells, index) => {
    const missing = Array<string>(width - cells.length).fill('');
    // A selection that starts inside a row has only that row's last cells.
    return `| ${(index === 0 ? [...missing, ...cells] : [...cells, ...missing]).join(' | ')} |`;
  });
  lines.splice(1, 0, `|${' --- |'.repeat(width)}`);
  return lines.join('\n');
};

const renderBlockMarkdownNode = (node: SelectionElement): string => {
  if (node.component === 'markdown-code') {
    const pre = findElement(node, (element) => element.tag === 'pre');
    return pre ? renderBlockMarkdownNode(pre) : '';
  }

  if (node.tag === 'pre' || (node.tag === 'code' && node.isCodeLines)) {
    const code = node.tag === 'code'
      ? node
      : findElement(node, (element) => element.tag === 'code');
    return formatCodeSelectionMarkdown(
      code ? getSelectionText(code) : getSelectionText(node),
      node.markdownLanguage || getCodeLanguageFromClassName(code?.className || ''),
    );
  }

  if (node.tag === 'ul' || node.tag === 'ol') return renderListMarkdown(node);
  if (TABLE_TAGS.has(node.tag)) return renderTableMarkdown(node);
  if (node.tag === 'hr') return '---';

  const text = renderBlocks(node.children).join('\n\n');
  if (node.tag === 'blockquote') return text && text.split('\n').map((line) => (line ? `> ${line}` : '>')).join('\n');
  if (/^h[1-6]$/.test(node.tag)) return text && `${'#'.repeat(Number(node.tag[1]))} ${text}`;
  return text;
};

const getContainingBlockCode = (node: Node): HTMLElement | null => {
  const element = node.nodeType === 1 ? node as Element : node.parentElement;
  return element?.closest<HTMLElement>('pre code') ?? null;
};

/** What a selection inside one list or table copies are bare items, rows or cells: this puts them back in it. */
const withContainer = (range: Range, nodes: SelectionNode[]): SelectionNode[] => {
  const container = range.commonAncestorContainer as Element;
  const tag = container.nodeType === 1 ? container.tagName.toLowerCase() : '';
  if (tag !== 'ul' && tag !== 'ol' && !TABLE_TAGS.has(tag)) return nodes;
  const list = describeElement(container, nodes);
  const items = Array.from(container.children).filter((child) => child.tagName.toLowerCase() === 'li');
  list.start += Math.max(0, items.findIndex((item) => item.contains(range.startContainer)));
  return [list];
};

export const rangeToMarkdown = (range: Range, plainText: string): string => {
  const startCode = getContainingBlockCode(range.startContainer);
  const endCode = getContainingBlockCode(range.endContainer);
  const nodes = toSelectionNodes(range.cloneContents());

  if (startCode && startCode === endCode) {
    return formatCodeSelectionMarkdown(
      nodes.map((node) => getSelectionText(node)).join(''),
      getBlockCodeLanguage(startCode),
    );
  }

  return renderBlocks(withContainer(range, nodes)).join('\n\n') || trimSelectionValue(plainText);
};

export const wrapMarkdownSelectionForChat = (markdown: string): string => {
  const longestBacktickRun = Math.max(0, ...Array.from(markdown.matchAll(/`+/g), (match) => match[0].length));
  const fence = '`'.repeat(Math.max(3, longestBacktickRun + 1));
  return `${fence}md\n${markdown}\n${fence}`;
};
