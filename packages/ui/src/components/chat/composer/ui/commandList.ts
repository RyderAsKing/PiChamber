import { fuzzyMatch } from '@/lib/utils';
import type { CatalogCommand } from '@/stores/useCommandCatalogStore';

/** `rank` decides which of two commands with one name runs: PiChamber's own before Pi, then Pi's own order. */
export const COMMAND_SOURCES: Record<CatalogCommand['source'], { name: string; filter: string; rank: number }> = {
  system: { name: 'System', filter: 'System', rank: 0 },
  extension: { name: 'Extension', filter: 'Extensions', rank: 1 },
  skill: { name: 'Skill', filter: 'Skills', rank: 2 },
  prompt: { name: 'Prompt', filter: 'Prompts', rank: 3 },
};

/** The commands that match what is typed, one per name, those that start with it first. */
export function listCommands(commands: readonly CatalogCommand[], query: string, source: CatalogCommand['source'] | null): CatalogCommand[] {
  const typed = query.trim().toLowerCase();
  const byName = new Map<string, CatalogCommand>();
  for (const command of [...commands].sort((a, b) => COMMAND_SOURCES[a.source].rank - COMMAND_SOURCES[b.source].rank)) {
    if (!byName.has(command.invocationName)) byName.set(command.invocationName, command);
  }
  const startsWithTyped = (command: CatalogCommand) => Number(typed !== '' && command.invocationName.toLowerCase().startsWith(typed));
  return [...byName.values()]
    .filter((command) => (!source || command.source === source)
      && (fuzzyMatch(command.invocationName, typed) || command.description?.toLowerCase().includes(typed)))
    .sort((a, b) => startsWithTyped(b) - startsWithTyped(a) || a.invocationName.localeCompare(b.invocationName));
}
