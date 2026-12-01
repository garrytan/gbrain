/**
 * Past-chat actions: the leak check every generated world must pass before any arm sees it.
 *
 * The eval asks an agent to finish a consumer task (book, order, schedule, message) whose required personal facts
 * appear only in the person's past conversations. A fact that also shows up in a conversation's title or file name,
 * in the task text, or in any tool's name, description or input schema can be found without reading a conversation,
 * so the task no longer measures memory. `checkWorld` reports every such leak, and every gold fact that no
 * conversation body states (an unsolvable task). The world generator and the run's launch check both refuse a world
 * with any problem. Preregistration: docs/benchmarks/2026-11-30-past-chat-actions-preregistration.md.
 *
 * Matching is on normalized text: Unicode NFKC, lower case, and every run of characters that is not a letter or a
 * digit read as one space, so `Sesame-Allergy.md`, "sesame allergy" and "SESAME, allergy" all match the form
 * "sesame allergy". A form matches only on whole words. A form shorter than three characters once normalized is a
 * problem in itself, because it can't be checked without matching ordinary words.
 */

export interface GoldFact {
  id: string;
  /** The fact as the grader needs it, such as "sesame" or "14C". */
  value: string;
  /** Other surface forms of the same fact, such as "March 3" and "3/3" for a date. */
  aliases?: string[];
}

export interface Conversation {
  /** Path of the conversation file relative to the world's folder. */
  file: string;
  title: string;
  body: string;
}

export interface Task {
  id: string;
  /** The request exactly as the agent receives it. */
  text: string;
  /** Ids of the gold facts the task needs. */
  facts: string[];
}

/** One tool as an MCP server lists it. */
export interface ToolListing {
  server: string;
  name: string;
  description?: string;
  inputSchema?: unknown;
}

export interface World {
  id: string;
  facts: GoldFact[];
  conversations: Conversation[];
  tasks: Task[];
  tools: ToolListing[];
}

export type LeakPlace = 'title' | 'filename' | 'task' | 'tool';

export interface Leak {
  fact: string;
  form: string;
  place: LeakPlace;
  /** The conversation file, task id or server/tool that leaks it. */
  at: string;
}

export interface WorldCheck {
  leaks: Leak[];
  problems: string[];
}

export const MIN_FORM_LENGTH = 3;

export function normalize(text: string): string {
  return text.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

function contains(haystack: string, form: string): boolean {
  return ` ${haystack} `.includes(` ${form} `);
}

function schemaStrings(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value.flatMap(schemaStrings);
  if (value && typeof value === 'object') return Object.entries(value).flatMap(([key, v]) => [key, ...schemaStrings(v)]);
  return [];
}

function fileStem(path: string): string {
  return path.replace(/\.[^./\\]+$/, '');
}

export function checkWorld(world: World): WorldCheck {
  const problems: string[] = [];
  const forms = new Map<string, string[]>();
  for (const fact of world.facts) {
    if (forms.has(fact.id)) problems.push(`fact ${fact.id}: the id is used twice, so one fact's forms would hide the other's`);
    const normalized = [...new Set([fact.value, ...(fact.aliases ?? [])].map(normalize))];
    for (const form of normalized) {
      if (form.length < MIN_FORM_LENGTH) problems.push(`fact ${fact.id}: form "${form}" is shorter than ${MIN_FORM_LENGTH} characters, so it can't be checked for leaks`);
    }
    forms.set(fact.id, [...(forms.get(fact.id) ?? []), ...normalized.filter(form => form.length >= MIN_FORM_LENGTH)]);
  }

  const places: Array<{ place: LeakPlace; at: string; text: string }> = [
    ...world.conversations.map(c => ({ place: 'title' as const, at: c.file, text: c.title })),
    ...world.conversations.map(c => ({ place: 'filename' as const, at: c.file, text: fileStem(c.file) })),
    ...world.tasks.map(t => ({ place: 'task' as const, at: t.id, text: t.text })),
    ...world.tools.map(t => ({
      place: 'tool' as const,
      at: `${t.server}/${t.name}`,
      text: [t.server, t.name, t.description ?? '', ...schemaStrings(t.inputSchema)].join(' \n '),
    })),
  ];
  const leaks: Leak[] = [];
  for (const { place, at, text } of places) {
    const haystack = normalize(text);
    for (const [fact, factForms] of forms) {
      for (const form of factForms) if (contains(haystack, form)) leaks.push({ fact, form, place, at });
    }
  }

  const bodies = world.conversations.map(c => normalize(c.body));
  for (const [fact, factForms] of forms) {
    if (!bodies.some(body => factForms.some(form => contains(body, form)))) {
      problems.push(`fact ${fact}: no conversation body states it, so a task that needs it can't be solved`);
    }
  }

  const known = new Set(world.facts.map(f => f.id));
  for (const task of world.tasks) {
    if (task.facts.length === 0) problems.push(`task ${task.id}: needs no gold fact, so it doesn't test memory`);
    for (const id of task.facts) if (!known.has(id)) problems.push(`task ${task.id}: names unknown fact ${id}`);
  }
  return { leaks, problems };
}
