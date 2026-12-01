import { describe, expect, test } from 'bun:test'
import { normalizeExtensionCommandArgs, parseExtensionChatItem, PI_EXTENSION_CARD_TYPE, renderRestatesText, tidyMessageRender } from './extension-ui'

describe('normalizeExtensionCommandArgs', () => {
  test('removes command separators and control characters', () => {
    expect(normalizeExtensionCommandArgs(' first\n/second\r\tvalue\u0000 ')).toBe('first /second  value')
  })
})

describe('parseExtensionChatItem', () => {
  test('keeps a card id and reads steps, the latest 200', () => {
    const steps = Array.from({ length: 205 }, (_, index) => ({ kind: 'tool', text: `step ${index}` }))
    const parsed = parseExtensionChatItem({ customType: PI_EXTENSION_CARD_TYPE, data: { id: 'run-1', component: 'steps', props: { steps } } })
    expect(parsed.kind).toBe('ui')
    if (parsed.kind !== 'ui' || parsed.descriptor.component.component !== 'steps') throw new Error('expected steps')
    expect(parsed.descriptor.id).toBe('run-1')
    expect(parsed.descriptor.component.steps).toHaveLength(200)
    expect(parsed.descriptor.component.steps[0]).toEqual({ kind: 'tool', text: 'step 5' })
  })

  test('passes a card\'s blocks through for the card to parse', () => {
    const blocks = [{ component: 'items', props: { items: [{ id: 'a', title: 'scout' }] } }]
    const parsed = parseExtensionChatItem({ customType: PI_EXTENSION_CARD_TYPE, data: { id: 'run', title: 'Run', blocks } })
    if (parsed.kind !== 'ui') throw new Error('expected a card')
    expect(parsed.descriptor.blocks).toBe(blocks)
    expect(parsed.descriptor.title).toBe('Run')
    // An empty list is no card body: the entry falls back like any unreadable card.
    expect(parseExtensionChatItem({ customType: PI_EXTENSION_CARD_TYPE, data: { blocks: [] } }).kind).toBe('fallback')
  })

  test('reads a card saved as pichamber.ui by 1.0.6 the same as a pichamber.card', () => {
    const data = { title: 'Deploy', component: 'badges', props: { items: [{ label: 'ok' }] }, actions: [{ label: 'Go', command: 'go' }] }
    const saved = parseExtensionChatItem({ customType: 'pichamber.ui', data: { protocol: 'pichamber-extension-ui', version: 1, ...data } })
    expect(saved.kind).toBe('ui')
    expect(saved).toEqual(parseExtensionChatItem({ customType: PI_EXTENSION_CARD_TYPE, data }))
  })

  test('parses a pichamber.card entry descriptor', () => {
    const parsed = parseExtensionChatItem({
      customType: PI_EXTENSION_CARD_TYPE,
      data: {
        title: 'Explore',
        component: 'progress',
        props: { label: 'Indexed', value: 40, max: 200 },
        actions: [{ label: 'Focus', command: 'explore:focus', args: 'src' }],
      },
    })
    expect(parsed.kind).toBe('ui')
    if (parsed.kind !== 'ui') return
    expect(parsed.descriptor.title).toBe('Explore')
    expect(parsed.descriptor.component).toEqual({
      component: 'progress',
      label: 'Indexed',
      value: 40,
      max: 200,
    })
    expect(parsed.descriptor.actions).toEqual([
      { label: 'Focus', command: 'explore:focus', args: 'src' },
    ])
  })

  test('accepts nested ui payload and namespaced custom types', () => {
    const nested = parseExtensionChatItem({
      customType: 'pichamber.explore',
      data: {
        ui: { component: 'kv', props: { rows: [{ label: 'Files', value: '12' }] } },
      },
    })
    expect(nested.kind).toBe('ui')
    if (nested.kind === 'ui') {
      expect(nested.descriptor.component.component).toBe('kv')
    }
  })

  test('falls back to a generic card for unknown components', () => {
    const parsed = parseExtensionChatItem({
      customType: PI_EXTENSION_CARD_TYPE,
      data: { component: 'hologram', props: { whatever: true } },
      text: 'note',
    })
    expect(parsed.kind).toBe('fallback')
    if (parsed.kind !== 'fallback') return
    expect(parsed.title).toBe(PI_EXTENSION_CARD_TYPE)
    expect(parsed.body).toContain('hologram')
    expect(parsed.body).toContain('note')
  })

  test('renders actions even when the component is unknown', () => {
    const parsed = parseExtensionChatItem({
      customType: PI_EXTENSION_CARD_TYPE,
      data: {
        component: 'unknown-thing',
        actions: [{ label: 'Run', command: 'ext.run' }],
      },
    })
    expect(parsed.kind).toBe('ui')
    if (parsed.kind !== 'ui') return
    expect(parsed.descriptor.actions?.map((action) => ('command' in action ? action.command : null))).toEqual(['ext.run'])
  })

  test('rejects unsafe action commands', () => {
    const parsed = parseExtensionChatItem({
      customType: PI_EXTENSION_CARD_TYPE,
      data: {
        component: 'badges',
        props: { items: ['a'] },
        actions: [
          { label: 'ok', command: 'good' },
          { label: 'leading slash', command: '/review' },
          { label: 'slash', command: 'a/b' },
          { label: 'traversal', command: '..etc' },
          { label: 'space', command: 'run now' },
          { label: 'no label' },
        ],
      },
    })
    expect(parsed.kind).toBe('ui')
    if (parsed.kind !== 'ui') return
    // Same rule as composer controls: one leading `/` is dropped.
    expect(parsed.descriptor.actions?.map((action) => ('command' in action ? action.command : null))).toEqual(['good', 'review'])
  })

  test('non-pichamber custom types render as fallback with their content', () => {
    const fromMessage = parseExtensionChatItem({
      customType: 'my-extension',
      details: { count: 3 },
      text: 'Status update',
    })
    expect(fromMessage.kind).toBe('fallback')
    if (fromMessage.kind !== 'fallback') return
    expect(fromMessage.title).toBe('my-extension')
    expect(fromMessage.body).toContain('"count": 3')

    const fromEntry = parseExtensionChatItem({
      customType: 'internal-state',
      data: { items: [1, 2] },
    })
    expect(fromEntry.kind).toBe('fallback')
  })

  test('handles versioned protocol and unknown versions as fallback', () => {
    const versioned = parseExtensionChatItem({
      customType: PI_EXTENSION_CARD_TYPE,
      data: {
        protocol: 'pichamber-extension-ui',
        version: 1,
        component: 'markdown',
        props: { body: 'ok' },
      },
    })
    expect(versioned.kind).toBe('ui')

    const future = parseExtensionChatItem({
      customType: PI_EXTENSION_CARD_TYPE,
      data: {
        protocol: 'pichamber-extension-ui',
        version: 99,
        component: 'markdown',
        props: { body: 'future' },
      },
    })
    expect(future.kind).toBe('fallback')
  })

  test('validates table and badge payloads', () => {
    const table = parseExtensionChatItem({
      customType: PI_EXTENSION_CARD_TYPE,
      data: {
        component: 'table',
        props: { columns: ['File', 'Status'], rows: [['a.ts', 'done'], ['ignored']] },
      },
    })
    expect(table.kind).toBe('ui')
    if (table.kind === 'ui' && table.descriptor.component.component === 'table') {
      expect(table.descriptor.component.rows).toHaveLength(2)
    } else {
      throw new Error('expected table component')
    }

    const badges = parseExtensionChatItem({
      customType: PI_EXTENSION_CARD_TYPE,
      data: {
        component: 'badges',
        props: { items: [{ label: 'ok', tone: 'success' }, 'plain', 42] },
      },
    })
    expect(badges.kind).toBe('ui')
    if (badges.kind === 'ui' && badges.descriptor.component.component === 'badges') {
      expect(badges.descriptor.component.items).toEqual([
        { label: 'ok', tone: 'success' },
        { label: 'plain', tone: 'neutral' },
      ])
    }
  })
})

describe('generalized card actions', () => {
  test('parses icon, disabled, loading, confirm, and promptForArgs fields', () => {
    const parsed = parseExtensionChatItem({
      customType: PI_EXTENSION_CARD_TYPE,
      data: {
        component: 'markdown',
        props: { body: 'Agents' },
        actions: [
          {
            label: 'Cancel',
            command: 'agents-cancel',
            args: 'research',
            icon: 'close',
            confirm: 'Cancel the research agent?',
          },
          { label: 'Spawn', command: 'agents-spawn', promptForArgs: { label: 'Agent name', placeholder: 'research' } },
          { label: 'Frozen', command: 'agents-frozen', disabled: true, loading: true },
        ],
      },
    })
    expect(parsed.kind).toBe('ui')
    if (parsed.kind !== 'ui') throw new Error('expected ui')
    expect(parsed.descriptor.actions?.[0]).toEqual({
      label: 'Cancel',
      command: 'agents-cancel',
      args: 'research',
      icon: 'close',
      confirm: 'Cancel the research agent?',
    })
    expect(parsed.descriptor.actions?.[1]).toEqual({
      label: 'Spawn',
      command: 'agents-spawn',
      promptForArgs: { label: 'Agent name', placeholder: 'research' },
    })
    expect(parsed.descriptor.actions?.[2]).toEqual({
      label: 'Frozen',
      command: 'agents-frozen',
      disabled: true,
      loading: true,
    })
  })

  test('truncates oversized action text and drops hostile commands', () => {
    const parsed = parseExtensionChatItem({
      customType: PI_EXTENSION_CARD_TYPE,
      data: {
        component: 'markdown',
        props: { body: '' },
        actions: [
          { label: `${'x'.repeat(300)}`, command: 'ok-command', args: `${'y'.repeat(5000)}` },
          { label: 'Bad', command: '../escape' },
          { label: 'Bad', command: 'a/b' },
          { label: 'Long icon', command: 'ok-command', icon: `${'i'.repeat(100)}` },
        ],
      },
    })
    expect(parsed.kind).toBe('ui')
    if (parsed.kind !== 'ui') throw new Error('expected ui')
    expect(parsed.descriptor.actions).toHaveLength(2)
    const actions = parsed.descriptor.actions ?? []
    const first = actions[0]
    const longIcon = actions[1]
    expect(first?.label).toHaveLength(128)
    expect(first && 'args' in first ? first.args : undefined).toHaveLength(2_000)
    expect(longIcon?.icon).toHaveLength(64)
  })
})

describe('renderRestatesText', () => {
  const FILL = '\u001b[48;2;20;40;20m';
  const RESET = '\u001b[49m';
  const TEXT = '## Result\n\nDoctor report\n\nRuntime\n- cwd: /work/project\n- async support: available';

  test('a fill-only, hard-wrapped copy of the text restates it', () => {
    const drawn = ['', `${FILL} Doctor report        ${RESET}`, `${FILL} Runtime              ${RESET}`, `${FILL} - cwd: /work/proj    ${RESET}`, `${FILL} ect                  ${RESET}`, `${FILL} - async support: available ${RESET}`];
    expect(renderRestatesText({ message: ['Doctor report · 5 lines'], messageExpanded: drawn }, TEXT)).toBe(true);
    expect(renderRestatesText({ message: ['Doctor report', 'Runtime', '- cwd: /work/project', '- async support: available'] }, TEXT)).toBe(true);
  });

  test('colour, a summary, or no text keeps the render', () => {
    expect(renderRestatesText({ message: ['\u001b[32mDoctor report\u001b[39m', 'Runtime', '- cwd: /work/project', '- async support: available'] }, TEXT)).toBe(false);
    expect(renderRestatesText({ message: ['✓ Doctor report', '2 checks'] }, TEXT)).toBe(false);
    expect(renderRestatesText({ message: ['Doctor report'] }, undefined)).toBe(false);
    // Two different fills draw something (a bar, a badge).
    expect(renderRestatesText({ message: [`${FILL}Doctor report Runtime${RESET}`, `\u001b[48;2;90;0;0m- cwd: /work/project - async support: available${RESET}`] }, TEXT)).toBe(false);
  });
});

describe('tidyMessageRender', () => {
  const FILL = '\u001b[48;2;1;1;5m';
  const OFF = '\u001b[49m';

  test('a box filled with one background loses the fill, its padding rows, indent, and trailing spaces', () => {
    const box = ['', `${FILL}${' '.repeat(30)}${OFF}`, `${FILL} Doctor report · 50 lines     ${OFF}`, `${FILL} \u001b[38;2;1;1;9m  Press the expand key for full output\u001b[39m${OFF}`, `${FILL}${' '.repeat(30)}${OFF}`];
    expect(tidyMessageRender(box, { dropKeyHints: true })).toEqual(['Doctor report · 50 lines']);
    // Without a Show more of the chat's own, the hint stays; its colour too.
    expect(tidyMessageRender(box)).toEqual(['Doctor report · 50 lines', '\u001b[38;2;1;1;9m  Press the expand key for full output']);
  });

  test('backgrounds that draw something stay', () => {
    const bars = ['\u001b[42m   \u001b[49m ok', '\u001b[41m \u001b[49m failed'];
    expect(tidyMessageRender(bars)).toEqual(bars);
    expect(tidyMessageRender(['  a', '    b', ''])).toEqual(['a', '  b']);
    expect(tidyMessageRender(['ctrl+o to expand'], { dropKeyHints: true })).toEqual([]);
  });
});
