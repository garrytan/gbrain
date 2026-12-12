/**
 * Part 5/6 members the 8.7 callers call, carried from the part 5/6 donor (engine-sql/part8-facades.ts installs them on
 * both SQL engines). Each member runs the statement its caller ran on master, through the engine's executor.
 */
import type { SqlExecutor } from './executor.ts';
import { refuseAborted } from './abort-aware.ts';
import { unscopedExecutor } from './brands.ts';
import type { EngineRawRead } from './cli-reads-ops.ts';
import * as accessCredentials from './access-credentials.ts';
import * as accessGrants from './access-grants.ts';
import * as sharedSkillMembers from './shared-skill-members.ts';

export class Part56Carried87SqlMembers {
  declare private readonly engineSql: SqlExecutor;
  /** Postgres only: engineSql whose statement a read-only session default refused (25006) runs once more in BEGIN READ WRITE, as executeRaw's did (#7183). */
  declare private readonly autocommitSql?: SqlExecutor;
  private get _part56c87Sql() { return refuseAborted(this.autocommitSql ?? this.engineSql); }
  private get _part56c87Raw(): EngineRawRead { const exec = this._part56c87Sql; return ((sql: string, params?: unknown[]) => exec.executeRaw(sql, params)) as EngineRawRead; }
  expireAllOauthCredentials() { return accessCredentials.expireAllOauthCredentials({ executeRaw: this._part56c87Raw }); }
  readLocalWriterMemberGrant(id: string) { return accessGrants.readLocalWriterMemberGrant(unscopedExecutor(this._part56c87Sql, 'access grants: a member local writer grant read ran unscoped through executeRaw'), id); }
  readOAuthClientMemberGrant(clientId: string, opts?: { lock?: boolean }) { return accessGrants.readOAuthClientMemberGrant(unscopedExecutor(this._part56c87Sql, 'access grants: a member client grant read ran unscoped through executeRaw'), clientId, opts); }
  readSharedSkillRevision(key: sharedSkillMembers.SharedSkillRevisionKey) { return sharedSkillMembers.readSharedSkillRevision(this._part56c87Sql, key); }
}
