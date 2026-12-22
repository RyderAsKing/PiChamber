export type ResourceScope = 'global' | 'project';

export interface ResourceItem {
  id: string;
  name: string;
  description?: string;
  content?: string;
  aliases?: string[];
  /** `global`, `project`, or where else it came from. */
  scope: string;
  readOnly?: boolean;
}

export interface ResourceForm {
  name: string;
  scope: ResourceScope;
  description: string;
  aliases: string;
  content: string;
}

const NAME_PATTERN = /^[a-z0-9_-]+$/i;

/** The words of a comma or space separated list. */
export const splitAliases = (value: string): string[] => value.split(/[,\s]+/).filter(Boolean);

/** Why this form cannot be saved, or null. */
export const resourceFormProblem = (noun: string, form: ResourceForm, directory: string | undefined): string | null => {
  if (!form.name) return `${noun} name is required`;
  if (!NAME_PATTERN.test(form.name)) return `${noun} name may only contain letters, numbers, dashes and underscores`;
  if (!form.content.trim()) return `${noun} content is required`;
  const aliases = splitAliases(form.aliases);
  if (aliases.length > 10) return `${noun}s support at most 10 aliases`;
  if (!aliases.every((alias) => NAME_PATTERN.test(alias))) return 'Aliases may only contain letters, numbers, dashes and underscores';
  if (form.scope === 'project' && !directory?.trim()) return `Project ${noun.toLowerCase()}s need an active project directory`;
  return null;
};

/** `new-snippet`, then `new-snippet-1`, whichever is still free. */
export const freeResourceName = (base: string, items: ResourceItem[]): string => {
  const taken = new Set(items.map((item) => item.name.toLowerCase()));
  let name = base;
  for (let counter = 1; taken.has(name); counter += 1) name = `${base}-${counter}`;
  return name;
};
