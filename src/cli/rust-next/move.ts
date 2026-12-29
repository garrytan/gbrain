/** `gbrain pages move` on the opt-in rust-next engine: the same arguments, preview and answers as on the other engines. The engine moves each page in one save. */
import { randomUUID } from 'node:crypto';
import { movePages, type ShownPlan } from '../../commands/pages-move.ts';
import type { GBrainConfig } from '../../core/config.ts';
import { getCliOptions } from '../../core/cli-options.ts';
import { OperationError, opError } from '../../core/ops/contract.ts';
import { digest } from '../../core/persistence/digest.ts';
import type { MoveOutcome } from '../../core/persistence/page-move.ts';
import { rustNextRefusal } from '../../core/rust-next/refusal.ts';
import { embedLater } from './embed.ts';
import { runRustNextCommand } from './save.ts';

const MOST = 200;
/** What stops all of them. Anything else that is wrong keeps only that one page from moving. */
const OF_ALL = ['unknown_source', 'permission_denied', 'internal_error', 'config_error', 'engine_capability_missing'];
const isOfOnePage = (e: unknown): e is OperationError => e instanceof OperationError && !OF_ALL.includes(e.code);

interface Shown { slug: string; path: string; facts: number; marks_private: boolean; revision: string; was: { revision: string; visibility: string; marked: boolean }; notices?: Array<{ why: string }> }
type Plan = ShownPlan & { notes: string[]; pages: Array<ShownPlan['pages'][number] & { was: string; becomes: string }> };

export async function runRustNextMove(config: GBrainConfig, args: string[]): Promise<void> {
  if (process.env.GBRAIN_ENFORCED_MEMBER) throw rustNextRefusal('GBRAIN_ENFORCED_MEMBER');
  const { as, room } = getCliOptions();
  if (as !== undefined) throw opError('invalid_params', '--as shows what a member reads. It moves nothing in his name.', 'Leave out --as.');
  if (room !== undefined) throw rustNextRefusal('--room');
  const move = (params: Record<string, unknown>) => runRustNextCommand(config, { local: true }, { program: 'gbrain' }, 'move_page', params);
  await movePages<Plan>({
    async plan({ slugs, from, to, open }) {
      if (from === to) throw opError('invalid_params', `Both sources are ${from}.`, 'Name another source with --to. Nothing was moved.');
      const names = [...new Set(slugs)];
      if (names.length > MOST) throw opError('invalid_params', `${names.length} pages are more than the ${MOST} that move in one run.`, 'Move them in smaller groups. Nothing was moved.');
      const plan: Omit<Plan, 'hash'> = { from, to, open, pages: [], blocked: [], already_moved: [], unfinished: [], old_files: [], notes: [] };
      for (const slug of names) {
        try {
          const page = await move({ slug, source_id: from, to, open, preview: true }) as unknown as Shown;
          plan.pages.push({ slug: page.slug, old_file: { path: page.path, hash: page.was.revision }, new_path: page.path, made_from: null, private: page.was.visibility === 'private', was: page.was.revision, becomes: page.revision,
            marks_private: !page.marks_private ? null : page.was.marked ? 'mark_missing' : 'leaves_private_source', counts: { facts: page.facts } });
          for (const { why } of page.notices ?? []) if (!plan.notes.includes(why)) plan.notes.push(why);
        } catch (e) {
          if (!isOfOnePage(e)) throw e;
          if (e.code === 'already_moved') plan.already_moved.push(slug);
          else plan.blocked.push({ slug, code: e.code, why: e.message, fix: e.suggestion ?? '' });
        }
      }
      return { ...plan, hash: digest(['rust-next-page-move-v1', plan]) };
    },
    async apply(plan, tick) {
      const outcomes: MoveOutcome[] = [];
      for (const page of plan.pages) {
        const id = randomUUID();
        try {
          const done = await move({ slug: page.slug, source_id: plan.from, to: plan.to, open: plan.open, expected_revision: page.was, request_id: id });
          outcomes.push({ slug: page.slug, status: 'moved', request_id: id, new_path: page.new_path, git_state: (done.persistence as { git_state?: string } | undefined)?.git_state ?? null });
        } catch (e) {
          if (!(e instanceof OperationError)) throw e;
          outcomes.push({ slug: page.slug, status: 'failed', request_id: id, new_path: null, git_state: null, code: e.code, why: `${e.message} ${e.suggestion ?? ''}`.trim() });
        }
        tick(page.slug);
      }
      embedLater(config);
      return outcomes;
    },
  }, args);
}
