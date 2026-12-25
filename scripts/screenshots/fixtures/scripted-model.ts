import { fauxProvider, fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai';

const CALL = __CHOICES_CALL__;
const CHECKS = __RELEASE_CHECKS__;
const textOf = (message) => (typeof message.content === 'string'
  ? message.content
  : (message.content ?? []).map((part) => part.text ?? '').join(''))
  // Any case, any punctuation: "run the release checks" works too.
  .toLowerCase().replace(/[^a-z0-9 ]/g, '').split(' ').filter(Boolean).join(' ');

export default function (pi) {
  pi.on('agent_end', async (event, ctx) => {
    const prompt = (event.messages ?? []).find((message) => message.role === 'user');
    if (!prompt || !textOf(prompt).includes("start the nightly backup")) return;
    setTimeout(() => ctx.ui.notify("Nightly backup finished: 3 projects, 0 errors", 'info'), 1500);
  });
  pi.registerTool({
    name: 'run_check',
    label: 'Run check',
    description: 'Run one release check.',
    parameters: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] },
    execute: async (toolCallId, params, signal, onUpdate, ctx) => {
      const check = CHECKS.find((candidate) => candidate.name === params.name) ?? CHECKS[0];
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, check.ms);
        signal?.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
      });
      if (!signal?.aborted) ctx.ui.notify(check.notice, 'info');
      return { content: [{ type: 'text', text: check.notice }], details: {} };
    },
  });
  const faux = fauxProvider({
    provider: 'demo',
    models: [{ id: 'demo-model', name: 'Demo Model', cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 200000, maxTokens: 8192 }],
    tokensPerSecond: 400,
  });
  const respond = (context) => {
    const last = context.messages.at(-1);
    const userIndex = context.messages.findLastIndex((message) => message.role === 'user');
    if (userIndex >= 0 && textOf(context.messages[userIndex]).includes("run the release checks")) {
      const done = context.messages.slice(userIndex).filter((message) => message.role === 'toolResult').length;
      if (done < CHECKS.length) {
        return fauxAssistantMessage([fauxToolCall('run_check', { name: CHECKS[done].name })], { stopReason: 'toolUse' });
      }
      return fauxAssistantMessage('All release checks passed.');
    }
    if (userIndex >= 0 && textOf(context.messages[userIndex]).includes("start the nightly backup")) {
      return fauxAssistantMessage("Started the nightly backup. I will report when it finishes.");
    }
    if (last?.role !== 'toolResult') {
      return fauxAssistantMessage([fauxToolCall('render_choices', CALL)], { stopReason: 'toolUse' });
    }
    const text = (last.content ?? []).map((part) => part.text ?? '').join('');
    return fauxAssistantMessage(text.includes('chose') ? "Going with the split header." : 'No problem. Tell me which one you want when you are ready.');
  };
  faux.setResponses(Array.from({ length: 200 }, () => respond));
  pi.registerProvider(faux.provider);
}
