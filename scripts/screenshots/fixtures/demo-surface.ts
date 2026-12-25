const OPTIONS = ['Allow once', 'Allow for this session', 'Deny', 'Deny with feedback'];
const OVERLAY = { overlay: true, overlayOptions: { width: 64, anchor: 'center', visible: (columns) => columns >= 80 } };

export default function (pi) {
  pi.on('user_bash', async (event, ctx) => {
    const overlay = event.command.startsWith('git rebase');
    if (!overlay && !event.command.startsWith('git push')) return;
    if (ctx.mode !== 'tui') {
      await ctx.ui.select('Permission required\nbash: ' + event.command, OPTIONS);
      return;
    }
    await ctx.ui.custom((tui, theme, keybindings, done) => {
      let selected = 0;
      // Colours come from Pi's theme, as extensions use them; the branch name
      // is plain SGR green, as a command's own output would be.
      const branch = event.command.split(' ').pop();
      const command = event.command.slice(0, event.command.length - branch.length) + '\x1b[32m' + branch + '\x1b[39m';
      return {
        render(width) {
          const rule = theme.fg('border', '─'.repeat(Math.max(0, width)));
          return [
            rule,
            ' ' + theme.bold(theme.fg('warning', 'Permission required')) + theme.fg('dim', '  bash'),
            '',
            '   ' + theme.bold(command),
            '',
            ' ' + theme.fg('muted', 'Rule  ') + theme.fg('text', "bash '" + event.command.split(' ').slice(0, 2).join(' ') + " *' asks before it runs"),
            '',
            ...OPTIONS.map((option, index) => (index === selected
              ? theme.bg('selectedBg', ' ' + theme.fg('accent', '› ' + (index + 1) + '. ' + option) + ' '.repeat(Math.max(0, width - option.length - 6)))
              : '   ' + theme.fg('dim', (index + 1) + '. ') + (index >= 2 ? theme.fg('error', option) : option))),
            '',
            ' ' + theme.fg('dim', '↑↓ choose · enter confirm · 1-4 quick pick · esc deny'),
            rule,
          ];
        },
        handleInput(data) {
          if (data === '\x1b') return done(undefined);
          if (data === '\r') return done(OPTIONS[selected]);
          if (data === '\x1b[A') selected = (selected + OPTIONS.length - 1) % OPTIONS.length;
          else if (data === '\x1b[B') selected = (selected + 1) % OPTIONS.length;
          else if (/^[1-4]$/.test(data)) return done(OPTIONS[Number(data) - 1]);
          else return;
          tui.requestRender();
        },
        invalidate() {},
      };
    }, overlay ? OVERLAY : undefined);
  });
}
