import { PGLiteEngine } from "./src/core/pglite-engine.ts"; import { GBrainOAuthProvider } from "./src/core/oauth-provider.ts";
import { sqlQueryForEngine } from "./src/core/sql-query.ts"; import { mintLegacyToken } from "./src/core/token-mint.ts";
import { dispatchToolCall } from "./src/mcp/dispatch.ts"; import { importFromContent } from "./src/core/import-file.ts";
const engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema();
await engine.executeRaw("INSERT INTO access_members (id) VALUES ($1), ($2)", ["alice-example", "carol-example"]);
await importFromContent(engine, "notes/alice-secret", "---\ntype: note\ntitle: S\nreadable_by: [member:alice-example]\n---\nSecret.", { sourceId: "default", noEmbed: true });
const pub = await mintLegacyToken(engine, { name: "pub", scopes: ["read", "write"], takesHolders: ["world"] });
const carol = await mintLegacyToken(engine, { name: "carol", scopes: ["read", "write"], takesHolders: ["world"] });
await engine.executeRaw("UPDATE access_tokens SET member_id = $2 WHERE id = $1::uuid", [carol.id, "carol-example"]);
const provider = new GBrainOAuthProvider({ sql: sqlQueryForEngine(engine), engine });
const pubAuth = await provider.verifyAccessToken(pub.token) as any, carolAuth = await provider.verifyAccessToken(carol.token) as any;
await engine.executeRaw("UPDATE access_members SET disabled_at = now() WHERE id = $1", ["carol-example"]);
const put = async (auth: any, slug: string, r: string) => JSON.parse((await dispatchToolCall(engine, "put_page", { slug, content: "---\ntype: note\ntitle: T\nreadable_by: " + r + "\n---\nB." }, { remote: true, transport: "http", auth, sourceId: "default", takesHoldersAllowList: ["world"] } as any)).content[0]!.text);
console.log(JSON.stringify({
  unboundSuggestion: (await put(pubAuth, "notes/missing", "[member:alice-example]")).suggestion,
  disabledSuggestion: (await put(carolAuth, "notes/missing", "[member:alice-example]")).suggestion,
  unboundCodes: [(await put(pubAuth, "notes/alice-secret", "[member:carol-example]")).code, (await put(pubAuth, "notes/missing", "[member:carol-example]")).code],
  disabledCodes: [(await put(carolAuth, "notes/alice-secret", "[member:carol-example]")).code, (await put(carolAuth, "notes/missing", "[member:carol-example]")).code],
}));
await engine.disconnect();
