/** chat_apps: what keeps messages of the chat apps linked on this machine from being collected or saved. Local owner only, and not recorded in the brain. */
import { existsSync } from 'node:fs';
import type { Check } from '../../doctor.ts';
import { gbrainPath, loadConfig } from '../../../core/config.ts';
import { opensHostBrain } from '../../../core/brain-storage.ts';
import { isRustNext } from '../../../core/rust-next/kind.ts';
import type { DoctorContext, DoctorEntry } from '../context.ts';

const applies = (ctx: DoctorContext): boolean => !ctx.remote && process.env.GBRAIN_ENFORCED_MEMBER === undefined && existsSync(gbrainPath('messages')) && opensHostBrain();

function onRust(ctx: DoctorContext): boolean {
  // silent-read-ok: a config that can't be read is the connection check's to report.
  try { return !ctx.engine && isRustNext(loadConfig()); } catch { return false; }
}

async function runChatAppsCheck(ctx: DoctorContext): Promise<Check[]> {
  if (!applies(ctx)) return [];
  const { messagesReport, notCollectedOnRust } = await import('../../../core/messages/report.ts');
  const { linked, problems } = messagesReport();
  const stopped = onRust(ctx) ? notCollectedOnRust() : null;
  const says = stopped ? [stopped] : problems;
  if (says.length) return [{ name: 'chat_apps', status: 'warn', message: says.join(' '), details: { problems: says }, fix_unavailable_reason: 'no_safe_automatic_fix' }];
  return linked.length ? [{ name: 'chat_apps', status: 'ok', message: `Messages are collected and saved: ${linked.join(', ')}.` }] : [];
}

export const chatAppsEntry: DoctorEntry = { name: 'chat_apps', emits: ['chat_apps'], tier: 'quick', unrecorded: true, ownerOnly: true, appliesTo: applies, run: runChatAppsCheck };
