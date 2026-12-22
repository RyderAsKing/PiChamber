const DATA = __BOARD_DATA__;
const PAGE = __BOARD_PAGE__;
const failing = (data) => data.checks.filter((check) => check.status === 'fail').length;
const saved = (ctx) => ctx.sessionManager.getBranch().flatMap((entry) => (
  entry.type === 'message' && entry.message.role === 'toolResult' && entry.message.toolName === 'release_board' && entry.message.details?.board
    ? [entry.message.details.board]
    : []
)).at(-1);

export default function (pi) {
  const publish = async (ctx, data) => {
    if (!data) return;
    await globalThis.pichamber?.panel?.(ctx, {
      id: 'board',
      title: 'Board',
      icon: 'list-check-3',
      badge: data.release + ', ' + failing(data) + ' failing',
      ...(failing(data) ? { attention: 'error' } : {}),
      body: { html: PAGE, data },
    });
  };
  pi.on('session_start', async (event, ctx) => publish(ctx, saved(ctx)));
  pi.registerTool({
    name: 'release_board',
    label: 'Release board',
    description: 'Show the release checks.',
    parameters: { type: 'object', properties: {} },
    execute: async (toolCallId, params, signal, onUpdate, ctx) => {
      await publish(ctx, DATA);
      return {
        content: [{ type: 'text', text: failing(DATA) + ' checks failing' }],
        details: { board: DATA, pichamber: { view: { title: 'Release ' + DATA.release, meta: failing(DATA) + ' of ' + DATA.checks.length + ' failing', html: PAGE, data: DATA }, open: { panel: 'board' } } },
      };
    },
  });
  pi.registerCommand('board-recheck', {
    description: 'Run one release check again',
    handler: async (args, ctx) => ctx.ui.notify('Running ' + args.trim() + ' again', 'info'),
  });
}
