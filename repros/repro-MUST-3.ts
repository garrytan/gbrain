import { PGLiteEngine } from "./src/core/pglite-engine.ts"; import { withRemoteCaller } from "./src/core/remote-caller.ts";
import { withCallerAccess } from "./src/core/search/private-visibility.ts"; import { withMemberClaim } from "./src/core/member-claim.ts";
import { remoteMemberPolicy } from "./src/core/rust-engine/served/remote-member-policy.ts";
const engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema();
const call = (claim: any, member: string, args: unknown[]) => (async () => withRemoteCaller(true, () =>
  withCallerAccess({ identity: [], audience: null, audienceIdentities: [], hidePrivate: true, owner: false } as any, () =>
    withMemberClaim(claim, () => (remoteMemberPolicy as any)(engine, member, async function(this: any, ...a: any[]) { return this[member](...a); })(...args)))))();
const floored = { clientId: "c1", sourceId: "default", allowedSources: ["default"], minTrust: "agent_written" };
console.log(JSON.stringify({
  searchKeywordBogus: await call(floored, "searchKeyword", ["q", { minTrust: "bogus" }]).then(() => "ok", (e: any) => e.code + ":" + e.why),
  pooledFactRowsBogus: await call(floored, "listPooledFactRows", [{ sourceId: "default", minTrust: "bogus" }, undefined, []]).then(() => "ok", (e: any) => e.code + ":" + e.why),
}));
let configReads = 0; const orig = engine.getConfig.bind(engine); engine.getConfig = (async (...a: any[]) => { configReads++; return (orig as any)(...a); }) as any;
const idx = await call({ clientId: "c1", sourceId: "default", allowedSources: ["default"] }, "readRequestIndexStates", [["idx"]]).then(() => "ok", (e: any) => e.detail);
console.log(JSON.stringify({ idx, configReads }));
await engine.disconnect();
