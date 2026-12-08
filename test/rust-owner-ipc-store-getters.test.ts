/**
 * Members that answer an object of functions (the store getters: persistenceUpkeepStore(), chronicleStore(), ...) on a
 * client of a Rust brain's owner (src/core/rust-engine/owner-ipc/routes.ts).
 *
 * 1. Protects: a client never forwards a member whose answer holds functions. A function does not cross the owner
 *    socket (codec.ts sends a plain object's data fields only), so the client would get `{}` back, and a call on it would
 *    throw a TypeError that callers such as the receipt health read swallow. A client refuses such a member by name.
 * 2. Fails on: a store getter added to BrainEngine, or left out of the REFUSE set, that routes `forward`.
 * 3. Existing coverage: rust-owner-ipc.test.ts checks two named getters refuse; nothing derived the list from the types.
 * 4. Seam: the TypeScript compiler over src/core/engine.ts reads every BrainEngine member's answer type.
 */
import { describe, expect, test } from 'bun:test';
import ts from 'typescript';
import { resolve } from 'node:path';
import { RUST_ENGINE_MEMBERS } from '../src/core/rust-engine/members.ts';
import { OWNER_IPC_ROUTES } from '../src/core/rust-engine/owner-ipc/routes.ts';

const REPO = resolve(import.meta.dir, '..');

/** Every BrainEngine member whose resolved answer is an object with at least one method or function-valued property. */
function membersAnsweringFunctions(): string[] {
  const file = resolve(REPO, 'src/core/engine.ts');
  const program = ts.createProgram([file], { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler, allowImportingTsExtensions: true, noEmit: true, strict: true, skipLibCheck: true });
  const checker = program.getTypeChecker();
  let engine: ts.Type | undefined;
  ts.forEachChild(program.getSourceFile(file)!, node => {
    if (ts.isInterfaceDeclaration(node) && node.name.text === 'BrainEngine') engine = checker.getTypeAtLocation(node);
  });
  if (!engine) throw new Error('BrainEngine not found');
  const holdsFunctions = (type: ts.Type): boolean => {
    if (type.isUnion()) return type.types.some(holdsFunctions);
    if (!(type.flags & ts.TypeFlags.Object) || checker.isArrayType(type) || checker.isTupleType(type)) return false;
    // A library value (Map, Set, Date, a typed array) crosses the socket as data: the codec encodes it by its kind.
    const declarations = (type.getSymbol() ?? type.aliasSymbol)?.getDeclarations() ?? [];
    if (declarations.length && declarations.every(d => program.isSourceFileDefaultLibrary(d.getSourceFile()) || d.getSourceFile().fileName.includes('/node_modules/'))) return false;
    return type.getProperties().some(prop => checker.getNonNullableType(checker.getTypeOfSymbol(prop)).getCallSignatures().length > 0);
  };
  const out: string[] = [];
  for (const prop of engine.getProperties()) {
    const answers = checker.getTypeOfSymbol(prop).getCallSignatures().map(sig => checker.getAwaitedType(sig.getReturnType()) ?? sig.getReturnType());
    if (answers.some(holdsFunctions)) out.push(prop.getName());
  }
  return out.sort();
}

describe('owner socket routes for members that answer functions', () => {
  // Value: protects=no member whose answer holds functions is forwarded to the owner; fails_when=a store getter routes forward
  // (the client would receive {} and a call on it throws); why_new=persistenceUpkeepStore, writerReleaseStore,
  // publicationJournalStore and chronicleStore were forwarded; seam=the compiler reads the answer types; no_claim=what the owner does
  test('every BrainEngine member that answers an object of functions is refused or local on a client', () => {
    const members = membersAnsweringFunctions().filter(member => member in RUST_ENGINE_MEMBERS);
    // The scan is not vacuous: the known store getters are found.
    expect(members).toEqual(expect.arrayContaining(['worktreeClaimStore', 'writerAdminStore', 'persistenceUpkeepStore', 'writerReleaseStore',
      'publicationJournalStore', 'chronicleStore', 'gitDurabilityStore', 'manualLinkStore']));
    const routes = OWNER_IPC_ROUTES as Record<string, string>;
    expect(members.filter(member => routes[member] === 'forward')).toEqual([]);
  }, 60_000);
});
