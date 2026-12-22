import { describe, expect, test } from 'bun:test'

import { parseExtensionChatItem, PI_EXTENSION_CARD_TYPE, renderRestatesText, tidyMessageRender } from './extension-ui'

const card = (data: unknown, customType = PI_EXTENSION_CARD_TYPE) => {
  const parsed = parseExtensionChatItem({ customType, data })
  return parsed.kind === 'ui' ? parsed.descriptor : parsed.kind
}
const body = (component: string, props: unknown) => {
  const parsed = card({ component, props })
  return typeof parsed === 'string' ? parsed : parsed.component
}

describe('what an extension can put on a card', () => {
  const steps = Array.from({ length: 205 }, (_, index) => ({ kind: 'tool', text: `step ${index}` }))

  test.each([
    ['markdown', { body: 'ok' }, { component: 'markdown', body: 'ok' }],
    ['markdown', { text: 'ok' }, { component: 'markdown', body: 'ok' }],
    ['markdown', {}, 'fallback'],
    ['kv', { rows: [{ label: 'Files', value: '12', tone: 'loud' }, { label: 'Bare' }, { value: 'no label' }, 7] },
      { component: 'kv', rows: [{ label: 'Files', value: '12', tone: 'neutral' }, { label: 'Bare', value: '' }] }],
    ['kv', { rows: [] }, 'fallback'],
    ['list', { items: [{ label: 'a', value: '1', tone: 'error' }] }, { component: 'list', items: [{ label: 'a', value: '1', tone: 'error' }] }],
    ['list', { rows: [{ label: 'a' }] }, { component: 'list', items: [{ label: 'a', value: '' }] }],
    ['table', { columns: ['File', 'Status'], rows: [['a.ts', 'done', 'extra'], [3], 'no row'] },
      { component: 'table', columns: ['File', 'Status'], rows: [['a.ts', 'done'], ['']] }],
    ['table', { columns: [], rows: [['a']] }, 'fallback'],
    ['progress', { label: 'Indexed', value: 40, max: 200 }, { component: 'progress', label: 'Indexed', value: 40, max: 200 }],
    ['progress', { value: 40, max: 0 }, { component: 'progress', value: 40, max: 100 }],
    ['progress', { value: 'half' }, 'fallback'],
    ['badges', { items: [{ label: 'ok', tone: 'success' }, 'plain', 42, { tone: 'info' }] },
      { component: 'badges', items: [{ label: 'ok', tone: 'success' }, { label: 'plain', tone: 'neutral' }] }],
    ['code', { code: 'ls', language: 'sh' }, { component: 'code', code: 'ls', language: 'sh' }],
    ['steps', { steps: [{ kind: 'tool', text: 'ls', state: 'failed' }, 'said', { text: ' ' }, { text: 'x'.repeat(2_001), state: 'odd' }] },
      { component: 'steps', steps: [{ kind: 'tool', text: 'ls', state: 'failed' }, { kind: 'text', text: 'said' }, { kind: 'text', text: `${'x'.repeat(2_000)}…` }] }],
    // A long run keeps its latest steps.
    ['steps', { steps }, { component: 'steps', steps: steps.slice(5) }],
    ['hologram', { whatever: true }, 'fallback'],
  ])('%s %j', (component, props, shown) => {
    expect(body(component, props)).toEqual(shown as never)
  })

  test('a card has an id, a title and blocks, and an empty list of blocks is no card', () => {
    const blocks = [{ component: 'items', props: { items: [{ id: 'a', title: 'scout' }] } }]
    expect(card({ id: 'run', title: 'Run', blocks })).toMatchObject({ id: 'run', title: 'Run', blocks })
    expect(card({ blocks: [] })).toBe('fallback')
  })

  test('cards from earlier releases and nested payloads read the same, a later protocol does not', () => {
    const data = { title: 'Deploy', component: 'badges', props: { items: ['ok'] } }
    const expected = card(data)
    expect(expected).toMatchObject({ title: 'Deploy' })
    expect(card({ protocol: 'pichamber-extension-ui', version: 1, ...data }, 'pichamber.ui')).toEqual(expected)
    expect(card({ ui: data }, 'pichamber.explore')).toEqual(expected)
    expect(card({ protocol: 'pichamber-extension-ui', version: 99, ...data })).toBe('fallback')
  })

  test('anything else shows its name, text and data', () => {
    const shown = (item: Parameters<typeof parseExtensionChatItem>[0]) => {
      const parsed = parseExtensionChatItem(item)
      return parsed.kind === 'fallback' ? [parsed.title, parsed.body] : parsed.kind
    }
    const [title, text] = shown({ customType: PI_EXTENSION_CARD_TYPE, data: { component: 'hologram' }, text: 'note' })
    expect(title).toBe(PI_EXTENSION_CARD_TYPE)
    expect(text).toContain('hologram')
    expect(text).toContain('note')
    expect(shown({ customType: 'my-extension', details: { count: 3 }, text: 'Status' })[0]).toBe('my-extension')
    expect(shown({ customType: 'my-extension', details: { count: 3 }, text: 'Status' })[1]).toContain('"count": 3')
    expect(shown({ customType: 'internal-state', data: { component: 'badges', props: { items: ['a'] } } })[0]).toBe('internal-state')
  })
})

describe('card buttons', () => {
  const action = (raw: unknown) => {
    // An unknown component still shows its buttons.
    const parsed = card({ component: 'unknown-thing', actions: [raw] })
    return typeof parsed === 'string' ? null : parsed.actions?.[0]
  }

  test.each([
    [{ label: 'Focus', command: 'explore:focus', args: ' src\n/lib\u0000 ' }, { label: 'Focus', command: 'explore:focus', args: 'src /lib' }],
    [{ label: 'Review', command: '/review' }, { label: 'Review', command: 'review' }],
    [{ label: 'Stop', command: 'stop', icon: 'close', variant: 'ghost', confirm: 'Stop it?' }, { label: 'Stop', command: 'stop', icon: 'close', variant: 'ghost', confirm: 'Stop it?' }],
    [{ label: 'Spawn', command: 'spawn', promptForArgs: { label: 'Name', placeholder: 'research' } }, { label: 'Spawn', command: 'spawn', promptForArgs: { label: 'Name', placeholder: 'research' } }],
    [{ label: 'Frozen', command: 'frozen', disabled: true, loading: true, variant: 'loud' }, { label: 'Frozen', command: 'frozen', disabled: true, loading: true }],
    [{ label: 'x'.repeat(300), command: 'ok', args: 'y'.repeat(5_000), icon: 'i'.repeat(100) }, { label: 'x'.repeat(128), command: 'ok', args: 'y'.repeat(2_000), icon: 'i'.repeat(64) }],
    [{ label: 'Open', open: { panel: 'crew', item: 'run-1' } }, { label: 'Open', open: { panel: 'crew', item: 'run-1' } }],
    [{ label: 'Open', open: { panel: 'Not OK' } }, null],
    [{ label: 'Open', open: { panel: 'crew', item: 'Not OK' } }, null],
    [{ label: 'slash', command: 'a/b' }, null],
    [{ label: 'traversal', command: '../escape' }, null],
    [{ label: 'space', command: 'run now' }, null],
    [{ label: 'no command' }, null],
    [{ command: 'no-label' }, null],
  ])('%j', (raw, shown) => {
    expect(action(raw) ?? null).toEqual(shown as never)
  })
})

describe("an extension's own drawing of its message", () => {
  const FILL = '\u001b[48;2;20;40;20m'
  const RESET = '\u001b[49m'
  const TEXT = '## Result\n\nDoctor report\n\nRuntime\n- cwd: /work/project\n- async support: available'
  const COPY = ['Doctor report', 'Runtime', '- cwd: /work/project', '- async support: available']

  test.each([
    ['a filled, hard-wrapped copy', { message: ['Doctor report · 5 lines'], messageExpanded: ['', ...['Doctor report', 'Runtime', '- cwd: /work/proj', 'ect', '- async support: available'].map((line) => `${FILL} ${line}   ${RESET}`)] }, TEXT, true],
    ['a plain copy', { message: COPY }, TEXT, true],
    ['a coloured copy', { message: ['\u001b[32mDoctor report\u001b[39m', ...COPY.slice(1)] }, TEXT, false],
    ['a summary', { message: ['✓ Doctor report', '2 checks'] }, TEXT, false],
    ['no text to compare', { message: ['Doctor report'] }, undefined, false],
    // Two fills draw something: a bar, a badge.
    ['two fills', { message: [`${FILL}Doctor report Runtime${RESET}`, `\u001b[48;2;90;0;0m- cwd: /work/project - async support: available${RESET}`] }, TEXT, false],
  ])('%s restates the text or not', (_name, render, text, restates) => {
    expect(renderRestatesText(render, text)).toBe(restates)
  })

  const hint = '\u001b[38;2;1;1;9m  Press the expand key for full output'
  const box = ['', `${FILL}${' '.repeat(30)}${RESET}`, `${FILL} Doctor report     ${RESET}`, `${FILL} ${hint}\u001b[39m${RESET}`, `${FILL}${' '.repeat(30)}${RESET}`]
  const bars = ['\u001b[42m   \u001b[49m ok', '\u001b[41m \u001b[49m failed']
  test.each([
    ['one fill goes, with its padding', box, false, ['Doctor report', hint]],
    ['a terminal key hint goes beside our own Show more', box, true, ['Doctor report']],
    ['only a key hint', ['ctrl+o to expand'], true, []],
    ['backgrounds that draw something stay', bars, false, bars],
    ['the common indent goes', ['  a', '    b', ''], false, ['a', '  b']],
  ])('%s', (_name, lines, dropKeyHints, shown) => {
    expect(tidyMessageRender(lines, { dropKeyHints })).toEqual(shown)
  })
})
