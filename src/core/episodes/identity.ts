import { createHash } from 'node:crypto';
import type { EpisodeEvent, EpisodeKind, EpisodeRead } from './types.ts';

export function opaqueId(namespace: string, ...parts: (string | number)[]): string {
  return 'id-' + createHash('sha256').update(JSON.stringify([namespace, ...parts])).digest('hex').slice(0, 32);
}

export function eventBase(req: EpisodeRead, kind: EpisodeKind, nativeId: string): EpisodeEvent {
  const { source_id, tenant, project, room } = req.scope;
  return {
    schema_version: 'engineering-event/v1', source_id, tenant, project, room,
    event_id: opaqueId('event', source_id, tenant, project, room, req.input.producer, nativeId, kind),
    producer_stream: req.input.id, seq: null, occurred_at: null, kind, status: 'unknown',
    provenance: 'observed', run_id: req.input.run_id ?? null, cited_event_ids: [], unknown_fields: [],
  };
}
