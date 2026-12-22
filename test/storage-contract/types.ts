/**
 * The storage correctness contract: what any GBrain storage engine must do.
 *
 * Scenarios see an engine only through this file. An adapter fills it in from
 * the engine's public surface (CLI, MCP and the page files) and never from its
 * tables. Retiring an engine removes its adapter; the scenarios stay.
 */

/** Two members of the brain. Neither is its owner. */
export type Caller = 'alice' | 'bob';

export interface Answer {
  ok: boolean;
  /** Machine-readable refusal code, null on success. */
  code: string | null;
  data: any;
  /** Everything the caller received, unparsed. */
  text: string;
}

export interface SavedPage { slug: string; content: string; revision: string }

/** A page as the owner holds it on the host, with nothing hidden. */
export interface OwnerPage { text: string; facts: string[]; takes: string[]; events: string[]; tags: string[] }

export interface Brain {
  call(caller: Caller, tool: string, args: Record<string, unknown>): Promise<Answer>;
  /** The routes this engine offers for replacing a whole page. */
  saveRoutes: readonly string[];
  save(caller: Caller, route: string, page: SavedPage): Promise<Answer>;

  /** Replace one word of a page without sending the rest. */
  editWord(caller: Caller, slug: string, revision: string, from: string, to: string): Promise<Answer>;

  /** Answers to a read that show only part of a page: a window of it, a view without its properties. */
  partialReads(caller: Caller, slug: string): Promise<{ kind: string; content: string }[]>;
  /** Save a page that is shorter on purpose, with the engine's own way of saying so. */
  shorten(caller: Caller, page: SavedPage): Promise<Answer>;

  /** Add text at the end of a page. A repeat with the same request id is the same append. */
  append(caller: Caller, slug: string, text: string, requestId: string): Promise<Answer>;
  /** Wait until a write that was accepted has ended, and return how. */
  settled(caller: Caller, answer: Answer): Promise<Answer>;

  ownerPage(slug: string, source?: string): Promise<OwnerPage | null>;
  /** The page's links in both directions with their types and dates, in a fixed order. */
  ownerLinks(slug: string): Promise<string[]>;
  /** How many earlier versions the page has. */
  ownerVersions(slug: string): Promise<number>;
  /** Several pages at once, in the order asked. */
  ownerPages(slugs: readonly string[], source?: string): Promise<(OwnerPage | null)[]>;
  ownerCall(tool: string, args: Record<string, unknown>): Promise<Answer>;

  writeFile(path: string, bytes: string, source?: string): Promise<void>;
  readFile(path: string, source?: string): Promise<string | null>;
  removeFile(path: string, source?: string): Promise<void>;
  listFiles(): Promise<string[]>;
  /** Give every page file a new time without changing it. */
  touchFiles(): Promise<void>;
  /** A second folder of page files, for `writeFile`, `readFile` and `ownerPage`. */
  addSource(name: string): Promise<void>;
  /** Import the page files, extraction included, wait until nothing is pending, and return what the import said. */
  sync(): Promise<string>;
  /** The engine's own nightly maintenance. */
  maintain(): Promise<void>;
  close(): Promise<void>;
}

export type Capability = 'members' | 'file-sync' | 'extraction' | 'maintenance';

export interface Adapter {
  engine: string;
  version: string;
  /** A capability that is absent makes the scenarios that need it `unsupported`. */
  capabilities: ReadonlySet<Capability>;
  open(): Promise<Brain>;
}

export interface Scenario {
  id: string;
  promise: 'lossless writes' | 'stable identity' | 'durable withdrawal';
  title: string;
  core: boolean;
  needs: readonly Capability[];
  /** `another` opens a second, empty brain. */
  run(brain: Brain, check: Check, another: () => Promise<Brain>): Promise<void>;
}

/** Records every broken expectation instead of stopping at the first one. */
export interface Check {
  that(step: string, holds: boolean, detail?: string): void;
  same(step: string, actual: unknown, expected: unknown): void;
  /** Something the outcomes ask to be listed without passing or failing. */
  note(text: string): void;
  /** A part of the scenario that was not tested on this engine. It keeps the result from being a pass. */
  gap(text: string): void;
}
