import type { BrainEngine } from '../engine.ts';
import type { GBrainConfig } from '../config.ts';
import type { ToolDef, SubagentHandlerData } from './types.ts';
import { buildBrainTools } from './tools/brain-allowlist.ts';
import { effectiveDelegation, DelegationDeniedError, type DelegationSnapshot } from './delegated-policy.ts';
import { BackgroundChatRefusedError, intersectBackgroundChatScope } from '../background-chat-policy.ts';
import { NO_SOURCES } from '../source-id.ts';
import { currentSubagentBackgroundChat } from './handlers/subagent-background-chat.ts';

export async function applyDelegatedData(engine: BrainEngine, snapshot: DelegationSnapshot | null, jobId: number, data: SubagentHandlerData): Promise<void> {
  if (!snapshot) return;
  const effective = await effectiveDelegation(engine, snapshot, jobId);
  data.source_id = effective.sourceId;
  data.allowed_tools = effective.tools;
  data.allowed_slug_prefixes = effective.slugPrefixes;
  data.brain_id = effective.brainId ?? undefined;
}

/** A stored/replayed tool call gets the fresh grant before touching brain state. */
export function guardDelegatedTools(engine: BrainEngine, config: GBrainConfig, snapshot: DelegationSnapshot | null, jobId: number, tools: ToolDef[], registryOverride: boolean, deferEmbeds = false): ToolDef[] {
  if (!snapshot) return tools;
  return tools.map(tool => ({ ...tool, async execute(input, toolCtx) {
    const effective = await effectiveDelegation(engine, snapshot, jobId);
    const opName = tool.name.replace(/^brain_/, '');
    if (!effective.tools.includes(opName)) throw new DelegationDeniedError(['delegated_tool_withdrawn']);
    const bg = currentSubagentBackgroundChat();
    let readSources = effective.readSources;
    let sourceId = effective.sourceId;
    if (bg?.enforced) {
      const scoped = await intersectBackgroundChatScope(engine, effective.readSources);
      if (scoped.withheld.length > 0 && scoped.permitted.length === 0) {
        const first = scoped.withheld[0]!;
        throw new BackgroundChatRefusedError(first.reason, scoped.withheld.map(w => w.sourceId), first.error);
      }
      readSources = scoped.permitted.length > 0 ? scoped.permitted : [NO_SOURCES];
      if (!scoped.permitted.includes(sourceId)) sourceId = scoped.permitted[0] ?? NO_SOURCES;
    }
    const current = registryOverride ? tool : buildBrainTools({
      subagentId: jobId, engine, config, sourceId,
      brainId: effective.brainId ?? undefined, allowedSlugPrefixes: effective.slugPrefixes, deferEmbeds,
      suppressBackgroundDecide: bg?.enforced === true,
      delegatedAuth: { clientId: effective.clientId, scopes: effective.scopes,
        sourceId, allowedSources: readSources, allowedOperations: effective.tools,
        ...(effective.takesHolders ? { takesHoldersAllowList: effective.takesHolders } : {}) },
    }).find(candidate => candidate.name === tool.name);
    if (!current) throw new DelegationDeniedError(['delegated_tool_unavailable']);
    return current.execute(input, toolCtx);
  } }));
}
