/** chat_apps: what keeps messages of the chat apps linked on this machine from being collected or saved. Local owner only, and not recorded in the brain. */
import { existsSync } from 'node:fs';
import type { Check } from '../../doctor.ts';
import { gbrainPath, loadConfig } from '../../../core/config.ts';
import { opensHostBrain } from '../../../core/brain-storage.ts';
import { isRustNext } from '../../../core/rust-next/kind.ts';
import type { DoctorContext, DoctorEntry } from '../context.ts';

function applies(ctx: DoctorContext): boolean {
  if (ctx.remote || process.env.GBRAIN_ENFORCED_MEMBER !== undefined) return false;
  // silent-read-ok: a GBRAIN_HOME that isn't a folder path is the connection check's to report.
  try { return existsSync(gbrainPath('messages')) && opensHostBrain(); } catch { return false; }
}

function onRust(ctx: DoctorContext): boolean {
  // silent-read-ok: a config that can't be read is the connection check's to report.
  try { return !ctx.engine && isRustNext(loadConfig()); } catch { return false; }
}

/** The chats are readable by the owner alone, so an agent with anybody else's key finds none of them and nothing looks wrong. */
async function nobodyReadsAsOwner(ctx: DoctorContext): Promise<boolean> {
  if (!ctx.engine) return false;
  const { ownerView } = await import('../../../core/access/owner.ts');
  return (await ownerView(ctx.engine)).bound_credentials.length === 0;
}

async function runChatAppsCheck(ctx: DoctorContext): Promise<Check[]> {
  const checks: Check[] = [];
  if (!applies(ctx)) return checks;
  const { messagesReport, notCollectedOnRust } = await import('../../../core/messages/report.ts');
  const { linked, problems } = messagesReport();
  const stopped = onRust(ctx) ? notCollectedOnRust() : null;
  const says = stopped ? [stopped] : problems;
  if (says.length) checks.push({ name: 'chat_apps', status: 'warn', message: says.join(' '), details: { problems: says }, fix_unavailable_reason: 'no_safe_automatic_fix' });
  else if (linked.length) checks.push({ name: 'chat_apps', status: 'ok', message: `Messages are collected and saved: ${linked.join(', ')}.${await nobodyReadsAsOwner(ctx)
    ? ' No key belongs to this brain’s owner yet, so an agent that connects with one finds none of them. docs/guides/message-apps.md has the commands, under "An agent that connects with a key".' : ''}` });
  return checks;
}

export const chatAppsEntry: DoctorEntry = { name: 'chat_apps', emits: ['chat_apps'], tier: 'quick', unrecorded: true, ownerOnly: true, appliesTo: applies, run: runChatAppsCheck };
