export default function (pi) {
  pi.registerTool({
    name: 'subagent',
    label: 'Subagent',
    description: 'Hand a task to a sub-agent.',
    parameters: { type: 'object', properties: { task: { type: 'string' } }, required: ['task'] },
    execute: async () => ({ content: [{ type: 'text', text: 'done' }], details: {} }),
  });
}
