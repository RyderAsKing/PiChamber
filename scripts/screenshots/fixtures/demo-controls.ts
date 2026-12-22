const MODES = ['economy', 'balance', 'premium'];
const THINKING = { economy: 'low', balance: 'medium', premium: 'high' };
const pickModel = (ctx, name) => {
  const available = ctx.modelRegistry.getAvailable();
  const sameProvider = available.filter((model) => model.provider === ctx.model?.provider);
  const models = (sameProvider.length > 1 ? sameProvider : available)
    .slice()
    .sort((a, b) => (a.cost?.input ?? 0) - (b.cost?.input ?? 0) || a.id.localeCompare(b.id));
  if (models.length < 2) return undefined;
  if (name === 'economy') return models[0];
  if (name === 'premium') return models[models.length - 1];
  return models[Math.floor(models.length / 2)];
};
const label = (name) => name[0].toUpperCase() + name.slice(1);

export default function (pi) {
  let mode = 'balance';
  let plan = false;
  const publish = async (ctx) => {
    await globalThis.pichamber?.control(ctx, {
      id: 'mode', kind: 'cycle', label: 'Mode', description: 'Model and thinking presets', value: mode,
      options: MODES.map((name) => ({ value: name, label: label(name), command: 'demo-mode ' + name })),
    });
    await globalThis.pichamber?.control(ctx, {
      id: 'plan', kind: 'toggle', label: 'Plan', description: 'Read-only planning before edits', value: plan, command: 'demo-plan',
    });
  };
  pi.registerCommand('demo-mode', {
    description: 'Switch the demo mode',
    handler: async (args, ctx) => {
      if (!MODES.includes(args.trim())) return;
      mode = args.trim();
      const model = pickModel(ctx, mode);
      if (model) await pi.setModel(model);
      pi.setThinkingLevel(THINKING[mode]);
      await publish(ctx);
    },
  });
  pi.registerCommand('demo-plan', {
    description: 'Toggle demo plan mode',
    handler: async (_args, ctx) => { plan = !plan; await publish(ctx); },
  });
  pi.on('session_start', async (_event, ctx) => publish(ctx));
}
