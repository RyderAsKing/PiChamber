export default function (pi) {
  pi.on('user_bash', async (event, ctx) => {
    if (!event.command.startsWith('git log')) return;
    await ctx.ui.select("Permission Required\nRequested bash command 'git log --oneline && echo hello && ls -la src | head -5' (matched 'git log *').\nAllow this command?", ['Allow Once', 'Allow Always', 'Reject', 'Reject with Reason']);
  });
}
