/**
 * Reads a `subagent` tool call's input. The bundled Sub-agents plugin and
 * packages such as pi-subagents share the tool name and the launch shapes
 * (`agent` + `task`, `tasks`, `chain`); pi-subagents also takes `workflow`
 * and management calls (`action`: guide, list, status, ...) that start no
 * child.
 */

const asRecord = (value: unknown): Record<string, unknown> | undefined => (
    value && typeof value === 'object' && !Array.isArray(value)
        ? value as Record<string, unknown>
        : undefined
);

const text = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

const firstLine = (value: string): string => value.split('\n').find((line) => line.trim())?.trim() ?? '';

const agentsOf = (list: unknown): string[] => (Array.isArray(list)
    ? list.map((item) => text(asRecord(item)?.agent) || 'agent')
    : []);

const MAX_DESCRIPTION = 100;

const clip = (value: string): string => (value.length > MAX_DESCRIPTION ? `${value.slice(0, MAX_DESCRIPTION - 1).trimEnd()}…` : value);

/**
 * How many children the call asks to start: one per `tasks` or `chain`
 * entry, one for `agent` or `workflow`, none for a management `action`.
 */
export const subagentLaunchCount = (input: unknown): number => {
    const record = asRecord(input);
    if (!record || text(record.action)) return 0;
    const tasks = agentsOf(record.tasks);
    if (tasks.length) return tasks.length;
    const chain = agentsOf(record.chain);
    if (chain.length) return chain.length;
    return text(record.agent) || record.workflow ? 1 : 0;
};

/** The row's description: what the call does, such as `scout · Explore this repo` or `guide · workflows`. */
export const describeSubagentCall = (input: unknown): string => {
    const record = asRecord(input);
    if (!record) return '';
    const options = asRecord(record.options);
    const action = text(record.action);
    if (action) {
        const target = text(options?.topic) || text(record.id).slice(0, 8) || text(record.agent);
        return clip(target ? `${action} · ${target}` : action);
    }
    const tasks = agentsOf(record.tasks);
    if (tasks.length) return clip(`Parallel · ${tasks.join(', ')}`);
    const chain = agentsOf(record.chain);
    if (chain.length) return clip(`Chain · ${chain.join(' → ')}`);
    const agent = text(record.agent);
    if (agent) {
        const task = firstLine(text(record.task));
        return clip(task ? `${agent} · ${task}` : agent);
    }
    return record.workflow ? 'Workflow' : '';
};
