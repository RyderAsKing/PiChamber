const RUNS = __CREW_RUNS__;
const STATE = { queued: 'waiting', running: 'working', done: 'done', failed: 'failed' };
const summary = (runs) => {
  const failed = runs.filter((run) => run.status === 'failed').length;
  return runs.length + ' agents' + (failed ? ', ' + failed + ' failed' : '');
};
// The model's provider logo, the run's place in the chain, and its state's icon.
const item = (run, withDetail) => ({
  id: run.id,
  title: run.agent,
  number: RUNS.findIndex((each) => each.id === run.id) + 1,
  icon: { provider: run.model.split('/')[0] },
  description: run.task,
  meta: run.time,
  status: { state: STATE[run.status] },
  ...(run.step ? { step: run.step } : {}),
  ...(withDetail ? { detail: [
    { component: 'kv', props: { rows: [
      { label: 'Model', value: run.model },
      { label: 'Took', value: run.time },
      { label: 'Tokens', value: run.tokens },
    ] } },
    { component: 'markdown', props: { body: run.answer } },
    { component: 'actions', props: { actions: [{ label: 'Run again', command: 'crew-rerun', args: run.id }] } },
  ] } : {}),
});
const view = (runs) => ({
  view: { title: 'Crew', meta: summary(runs), blocks: [{ component: 'items', props: { layout: 'cards', items: runs.map((run) => item(run, false)) } }] },
  open: { panel: 'crew' },
});
const panel = (runs) => {
  const working = runs.filter((run) => run.status === 'running' || run.status === 'queued');
  const finished = runs.filter((run) => !working.includes(run));
  return {
    id: 'crew',
    title: 'Crew',
    icon: 'robot-2',
    badge: working.length ? working.length + ' working' : summary(runs),
    count: working.length,
    ...(runs.some((run) => run.status === 'failed') ? { attention: 'warning' } : {}),
    body: { blocks: [
      ...(working.length ? [{ component: 'section', props: { title: 'Working', count: working.length, blocks: [{ component: 'items', props: { layout: 'cards', items: working.map((run) => item(run, true)) } }] } }] : []),
      { component: 'section', props: { title: 'Finished', count: finished.length, blocks: [{ component: 'items', props: { items: finished.map((run) => item(run, true)) } }] } },
    ] },
  };
};
const savedRuns = (ctx) => ctx.sessionManager.getBranch().flatMap((entry) => (
  entry.type === 'message' && entry.message.role === 'toolResult' && entry.message.toolName === 'crew'
    ? entry.message.details?.runs ?? []
    : []
));

export default function (pi) {
  const publish = async (ctx, runs) => {
    if (runs.length > 0) await globalThis.pichamber?.panel?.(ctx, panel(runs));
  };
  pi.on('session_start', async (event, ctx) => publish(ctx, savedRuns(ctx)));
  pi.registerTool({
    name: 'crew',
    label: 'Crew',
    description: 'Hand a task to a scout, a tester and a reviewer.',
    parameters: { type: 'object', properties: { task: { type: 'string' } }, required: ['task'] },
    execute: async (toolCallId, params, signal, onUpdate, ctx) => {
      await publish(ctx, RUNS);
      return { content: [{ type: 'text', text: summary(RUNS) }], details: { runs: RUNS, pichamber: view(RUNS) } };
    },
  });
  pi.registerCommand('crew-rerun', {
    description: 'Run one crew member again',
    handler: async (args, ctx) => ctx.ui.notify('Running ' + args.trim() + ' again', 'info'),
  });
}
