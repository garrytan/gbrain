/**
 * Counts the principal sessions a multi-user Rust store opens and releases, on each of its two handles.
 *
 * openPrincipalSession (src/core/rust-engine/principal-session.ts) runs admission on `readView(store)`: the read-lane
 * handle `store.readBrain` when the addon has one. That handle shares the session table with `store.brain` (the
 * `scopes` table in rust/crates/gbrain-napi/src/store_binding.rs). The counter wraps both handles apart, so a test can
 * assert that a request opens and releases exactly one session on the read lane and none on the write lane: a later
 * move back to `store.brain` then fails the test instead of passing unnoticed.
 */
type Handle = Record<string, (...a: unknown[]) => unknown>;
interface Counts { opens: number; releases: number }

export interface SessionCounter {
  readonly read: Counts;
  readonly write: Counts;
  /** Handles minted and not yet released, on either handle. */
  readonly live: Set<string>;
  /** The newest handle minted, on either handle. */
  last: string | null;
  readonly brain: Handle;
}

/** Wraps `mintScope` and `releaseScope` on `store.brain` and on `store.readBrain`. */
export function countSessions(store: { brain: unknown; readBrain?: unknown }): SessionCounter {
  const counter: SessionCounter = {
    read: { opens: 0, releases: 0 }, write: { opens: 0, releases: 0 }, live: new Set(), last: null, brain: store.brain as Handle,
  };
  const wrap = (handle: Handle, counts: Counts) => {
    const mint = handle.mintScope!.bind(handle);
    const release = handle.releaseScope!.bind(handle);
    handle.mintScope = async (...a: unknown[]) => {
      const out = await mint(...a) as { handle: string };
      counts.opens++; counter.live.add(out.handle); counter.last = out.handle;
      return out;
    };
    handle.releaseScope = (...a: unknown[]) => { counts.releases++; counter.live.delete(String(a[0])); return release(...a); };
  };
  wrap(store.brain as Handle, counter.write);
  if (store.readBrain && store.readBrain !== store.brain) wrap(store.readBrain as Handle, counter.read);
  return counter;
}

/** The counts now, to diff a request against. */
export function sessionMark(counter: SessionCounter): { read: Counts; write: Counts; last: string | null } {
  return { read: { ...counter.read }, write: { ...counter.write }, last: counter.last };
}

/**
 * What one request did: sessions opened and released on each handle, the handles still live, and whether the
 * request's own session is still in the shared table (checkScope on the write-lane handle refuses a released one).
 */
export async function sessionDelta(counter: SessionCounter, mark: ReturnType<typeof sessionMark>) {
  const minted = counter.last !== mark.last ? counter.last : null;
  const inTable = minted === null ? false
    : await (counter.brain.checkScope!(minted) as Promise<unknown>).then(() => true, () => false);
  return {
    read: { opened: counter.read.opens - mark.read.opens, released: counter.read.releases - mark.read.releases },
    write: { opened: counter.write.opens - mark.write.opens, released: counter.write.releases - mark.write.releases },
    live: counter.live.size,
    inTable,
  };
}
