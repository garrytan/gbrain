/**
 * `gbrain repair table-rules`: give a main table its primary key, defaults, NOT NULL and links back (src/core/table-rules.ts
 * holds the rules and the repair). One item per table, parents first, each in one transaction. Nothing is deleted: a row that
 * cannot stay goes into gbrain_repair.set_aside. `--all` and doctor remediation include it. Brain-wide, no journal admission.
 */
import { lostTableRules, repairTableRules, tableRulesLine } from '../table-rules.ts';
import type { RepairHandler } from './core.ts';

export const tableRulesRepair: RepairHandler = {
  kind: 'table-rules',
  publication: 'projection',
  embeds: false,
  // The catalog says what is still lost, so a resumed run plans every table again (the cursor never skips one).
  async plan(engine) {
    const lost = await lostTableRules(engine);
    const tables = [...new Set(lost.map(rule => rule.table))];
    return { items: tables.map((table, index) => ({ cursor: { phase: 0, id: index + 1 }, source_id: '(brain)', slug: table, chars: 0, action: 'restore_table_rules' })),
      residuals: {}, ...(tables.length ? { details: { lost } } : {}) };
  },
  async apply(ctx, item) {
    const { status, ...detail } = await repairTableRules(ctx.engine, item.slug);
    ctx.logger.info(tableRulesLine({ status, ...detail }));
    return { applied: status === 'repaired', outcome: status, ...(detail.reason ? { reason: detail.reason } : {}), detail };
  },
  render(details) {
    const { lost } = details as { lost: Awaited<ReturnType<typeof lostTableRules>> };
    return [...new Set(lost.map(rule => rule.table))].map(table => `  ${table}: ${lost.filter(rule => rule.table === table)
      .map(rule => rule.rule === 'key' ? 'primary key' : rule.rule === 'link' ? `link ${rule.column} to ${rule.parent}` : `${rule.rule === 'default' ? 'default' : 'NOT NULL'} ${rule.column}`).join(', ')}`);
  },
};
