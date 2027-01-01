import { mount, settle, wholePage } from '@/test-kit/page';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';

import { UNASSIGNED_SHORTCUT } from '@/lib/shortcuts';
import { useUIStore } from '@/stores/useUIStore';
import { HelpDialog } from './HelpDialog';

const initialUI = useUIStore.getState();
let view: { unmount: () => Promise<void> } | null = null;

beforeEach(() => {
  useUIStore.setState(initialUI, true);
});

afterEach(async () => {
  if (view) await view.unmount();
  view = null;
  useUIStore.setState(initialUI, true);
});

describe('HelpDialog', () => {
  test('renders readable labels, favorite-model shortcuts, and live overrides including cleared prefix', async () => {
    useUIStore.setState({ isHelpDialogOpen: true, shortcutOverrides: {} });
    view = await mount(<HelpDialog />);

    const initialText = wholePage.text();
    expect(initialText).toContain('Toggle terminal dock');
    expect(initialText).toContain('Toggle services menu');
    expect(initialText).not.toContain('helpDialog.item.');
    expect(initialText).toContain('Cycle favorite model forward');
    expect(initialText).toContain('Cycle favorite model backward');
    expect(initialText).toContain('Ctrl + 1…0');

    await settle(() => {
      useUIStore.setState({
        shortcutOverrides: {
          switch_context_surface: 'mod+alt',
          cycle_favorite_model_forward: UNASSIGNED_SHORTCUT,
        },
      });
    });
    expect(wholePage.text()).toContain('Ctrl + Alt + 1…0');
    expect(wholePage.text()).toContain('Unassigned');

    await settle(() => {
      useUIStore.setState({
        shortcutOverrides: { switch_context_surface: UNASSIGNED_SHORTCUT },
      });
    });
    expect(wholePage.text()).not.toContain('1…0');
    expect(wholePage.text()).toContain('Unassigned');
  });
});
