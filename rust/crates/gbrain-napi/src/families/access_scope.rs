//! Multi-user sessions (lane L4, interface I-6): `mintScope`, `checkScope`, `scopeGrant` and
//! `releaseScope`.
//!
//! The server's hello handler (lane L3) hands the client's bearer token to `mintScope`; the store
//! verifies it (`Store::authenticate_bearer`) and admits it through the member gate
//! (`Scope::from_principal`), and the binding keeps the `Scope` here, behind a handle (a `u64`
//! the store mints). TypeScript holds the handle, never a scope's parts: there is no call that
//! builds a scope from fields. Before each member call of that session the server calls
//! `checkScope(handle)`, which revalidates the scope against the store's current records, so a
//! revoke or a narrowing committed between two calls takes effect on the next one. A handle is
//! tied to the store that minted it: after `close` (or a reopen) every older handle refuses. A handle also names its
//! table: `<table id in hex>.<number>`, the id unique per table by construction, so a handle of another table, another `Brain` or another
//! loaded copy of the addon in the same process is not found and refuses. The table holds at most [`MAX_SCOPES`] sessions; a mint past that refuses.
//!
//! Every refusal is `permission_denied` with the same message, whatever the cause.

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use gbrain_store::access_record::RecordInputs;
use gbrain_store::scope::Scope;
use gbrain_store::{Store, StoreError};
use napi::Env;
use napi::bindgen_prelude::Object;
use napi_derive::napi;
use serde_json::{Value, json};

use crate::store_binding::Brain;

/// The most sessions one handle keeps open.
pub(crate) const MAX_SCOPES: usize = 4096;

/// One open session: the scope, the store it was minted on and the close count at the time.
struct Entry {
    store: usize,
    closes: u64,
    scope: Scope,
}

/// The sessions of one `Brain` handle. `id` names the table in every handle it mints (unique per table, so two tables
/// of one process, in this addon copy or another, never share it); `next` is the last number it minted.
pub(crate) struct ScopeTable {
    id: u128,
    next: u64,
    entries: HashMap<u64, Entry>,
}

impl Default for ScopeTable {
    fn default() -> Self {
        Self {
            id: table_id(),
            next: 0,
            entries: HashMap::new(),
        }
    }
}

/// Tables made so far by this loaded copy of the addon.
static TABLES_MADE: AtomicU64 = AtomicU64::new(0);

/// One round of a bijective mixer on 64 bits (the splitmix64 finalizer), so a table id does not show an address or a
/// plain count, and two different inputs never give the same output.
fn mix(mut x: u64) -> u64 {
    x = (x ^ (x >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
    x = (x ^ (x >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
    x ^ (x >> 31)
}

/// A table id no other table of the process has, not by chance but by construction: the high half is the address of
/// a static of this loaded copy of the addon (every loaded copy has its own statics, at addresses that differ while
/// both are loaded) and the low half counts the tables this copy made. Each half goes through a bijective mix, so
/// two tables of one copy differ in the low half and a table of another copy differs in the high half.
fn table_id() -> u128 {
    let image = std::ptr::addr_of!(TABLES_MADE) as usize as u64;
    let made = TABLES_MADE.fetch_add(1, Ordering::Relaxed);
    (u128::from(mix(image)) << 64) | u128::from(mix(made))
}

fn refused() -> StoreError {
    StoreError::new(
        "permission_denied",
        "this credential cannot open a multi-user session on this brain",
    )
}

fn store_id(store: &Arc<Store>) -> usize {
    Arc::as_ptr(store) as usize
}

impl ScopeTable {
    /// Drops every entry minted on another store or before the last close.
    fn prune(&mut self, store: usize, closes: u64) {
        self.entries
            .retain(|_, e| e.store == store && e.closes == closes);
    }

    /// Mints a session handle (`<table id>.<number>`). Refuses when the table is full, or when its numbers ran out
    /// (a number is never reused, so the counter does not wrap).
    fn insert(&mut self, store: usize, closes: u64, scope: Scope) -> Result<String, StoreError> {
        self.prune(store, closes);
        if self.entries.len() >= MAX_SCOPES {
            return Err(refused());
        }
        let number = self.next.checked_add(1).ok_or_else(refused)?;
        self.next = number;
        self.entries.insert(
            number,
            Entry {
                store,
                closes,
                scope,
            },
        );
        Ok(format!("{:x}.{number}", self.id))
    }

    /// The entry number `handle` names in this table, or None for a handle that is not well formed, names another table,
    /// or is not spelled the way the table prints it (no zero padding, no plus sign, lower-case hex): one session has
    /// one handle, so no other spelling can use or release it.
    fn number(&self, handle: &str) -> Option<u64> {
        let (id, number) = handle.split_once('.')?;
        if u128::from_str_radix(id, 16).ok()? != self.id {
            return None;
        }
        let number = number.parse::<u64>().ok()?;
        (handle == format!("{:x}.{number}", self.id)).then_some(number)
    }

    /// The scope of `handle` when it was minted by this table on `store` since the last close.
    fn get(&mut self, handle: &str, store: usize, closes: u64) -> Option<Scope> {
        let number = self.number(handle)?;
        let live = self
            .entries
            .get(&number)
            .is_some_and(|e| e.store == store && e.closes == closes);
        if !live {
            self.entries.remove(&number);
            return None;
        }
        self.entries.get(&number).map(|e| e.scope.clone())
    }

    /// Forgets the session `handle` names here (nothing if it names none).
    fn forget(&mut self, handle: &str) {
        if let Some(number) = self.number(handle) {
            self.entries.remove(&number);
        }
    }
}

/// Drops the session `handle` from `table` (after the store refused it).
pub(crate) fn forget_scope(table: &Mutex<ScopeTable>, handle: &str) {
    table
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .forget(handle);
}

/// The answer of a session's revalidation, with the handle dealt with: only a refusal (the key revoked, the member or
/// the owner changed) drops it. A store fault (`store_io`, `store_corrupt`) is the caller's error and leaves the
/// session alone, so the next call, once the disk is back, still finds it while the credential is valid.
fn settle_check(
    table: &Mutex<ScopeTable>,
    handle: &str,
    checked: Result<(), StoreError>,
) -> Result<(), StoreError> {
    if checked
        .as_ref()
        .is_err_and(|e| e.code == "permission_denied")
    {
        forget_scope(table, handle);
    }
    checked
}

impl Brain {
    /// The scope of a live session `handle` minted on this handle's current store since the last close, for a
    /// transaction that re-checks it inside itself (`beginTransaction`'s `scopeHandle`). A dead handle refuses.
    pub(crate) fn session_scope(&self, handle: &str) -> Result<Scope, StoreError> {
        let closes = self.closes.load(Ordering::SeqCst);
        let id = self.current().as_ref().map(store_id).ok_or_else(refused)?;
        self.scopes
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(handle, id, closes)
            .ok_or_else(refused)
    }
}

#[napi]
impl Brain {
    /// `mintScope(bearer)`: verifies the token and admits it through the member gate; resolves
    /// `{ handle }` (a decimal string). Refuses `permission_denied` otherwise.
    #[napi]
    pub fn mint_scope<'env>(&self, env: &'env Env, bearer: String) -> napi::Result<Object<'env>> {
        let table = self.scopes.clone();
        let closes = self.closes.load(Ordering::SeqCst);
        let current = self.current();
        self.run(env, move |s| {
            let id = current.as_ref().map(store_id).ok_or_else(refused)?;
            let principal = s.authenticate_bearer(&bearer)?;
            let scope = Scope::from_principal(s, &principal)?;
            let handle = table
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .insert(id, closes, scope)?;
            Ok(json!({ "handle": handle.to_string() }))
        })
    }

    /// `checkScope(handle)`: revalidates the session against the store's current records before a
    /// call; resolves `{}` or refuses `permission_denied` (and drops the handle).
    #[napi]
    pub fn check_scope<'env>(&self, env: &'env Env, handle: String) -> napi::Result<Object<'env>> {
        let table = self.scopes.clone();
        let closes = self.closes.load(Ordering::SeqCst);
        let current = self.current();
        self.run(env, move |s| {
            let id = current.as_ref().map(store_id).ok_or_else(refused)?;
            let scope = table
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .get(&handle, id, closes)
                .ok_or_else(refused)?;
            settle_check(&table, &handle, scope.revalidate(s))?;
            Ok(json!({}))
        })
    }

    /// `scopeGrant(handle)`: the verified token row (no hash) of a live session, from which the
    /// server builds the call's grant; refuses `permission_denied` for a dead handle.
    #[napi]
    pub fn scope_grant<'env>(&self, env: &'env Env, handle: String) -> napi::Result<Object<'env>> {
        let table = self.scopes.clone();
        let closes = self.closes.load(Ordering::SeqCst);
        let current = self.current();
        self.run(env, move |_s| {
            let id = current.as_ref().map(store_id).ok_or_else(refused)?;
            let scope = table
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .get(&handle, id, closes)
                .ok_or_else(refused)?;
            Ok(scope
                .principal()
                .map(|p| p.row().clone())
                .unwrap_or(Value::Null))
        })
    }

    /// `scopeCallerRecord(handle, inputs)`: the caller record the store builds for a live session's principal
    /// (`gbrain_store::access_record`), from which every privacy policy of its calls is derived. Refuses
    /// `permission_denied` for a dead handle, and when the token is no longer bound to the session's member.
    #[napi]
    pub fn scope_caller_record<'env>(
        &self,
        env: &'env Env,
        handle: String,
        inputs: Value,
    ) -> napi::Result<Object<'env>> {
        let table = self.scopes.clone();
        let closes = self.closes.load(Ordering::SeqCst);
        let current = self.current();
        self.run(env, move |s| {
            let id = current.as_ref().map(store_id).ok_or_else(refused)?;
            let scope = table
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .get(&handle, id, closes)
                .ok_or_else(refused)?;
            let principal = scope.principal().ok_or_else(refused)?;
            let inputs: RecordInputs =
                crate::store_binding::required(inputs, "scopeCallerRecord inputs")?;
            s.scope_caller_record(principal, &inputs)
        })
    }

    /// `tokenCallerRecord(bearer, inputs)`: the caller record the store builds for any live token, with no session
    /// and no owner gate (a trusted local read for diagnosis and the differential tests). An unknown token reads
    /// `permission_denied`.
    #[napi]
    pub fn token_caller_record<'env>(
        &self,
        env: &'env Env,
        bearer: String,
        inputs: Value,
    ) -> napi::Result<Object<'env>> {
        self.run(env, move |s| {
            let principal = s.authenticate_bearer(&bearer)?;
            let inputs: RecordInputs =
                crate::store_binding::required(inputs, "tokenCallerRecord inputs")?;
            s.token_caller_record(principal.token_id(), &inputs)
        })
    }

    /// `releaseScope(handle)`: forgets the session (connection closed). Never refuses.
    #[napi]
    pub fn release_scope(&self, handle: String) {
        forget_scope(&self.scopes, &handle);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_handle_from_another_store_or_before_a_close_is_dead() {
        let mut t = ScopeTable::default();
        let scope = Scope::trusted_local(&json!({}));
        let h = t.insert(1, 0, scope.clone()).unwrap();
        assert!(t.get(&h, 1, 0).is_some());
        assert!(t.get(&h, 1, 1).is_none(), "a close kills it");
        let h = t.insert(1, 0, scope.clone()).unwrap();
        assert!(t.get(&h, 2, 0).is_none(), "another store kills it");
        assert!(t.get("999", 1, 0).is_none());
    }

    #[test]
    fn two_tables_never_mint_the_same_handle() {
        let scope = Scope::trusted_local(&json!({}));
        let (mut a, mut b) = (ScopeTable::default(), ScopeTable::default());
        let ha = a.insert(1, 0, scope.clone()).unwrap();
        let hb = b.insert(1, 0, scope).unwrap();
        assert_ne!(ha, hb);
        assert!(
            b.get(&ha, 1, 0).is_none(),
            "a handle of another table is dead here"
        );
        assert!(a.get(&hb, 1, 0).is_none());
    }

    #[test]
    fn a_handle_names_its_table_and_a_malformed_one_is_dead() {
        let mut t = ScopeTable::default();
        let scope = Scope::trusted_local(&json!({}));
        let h = t.insert(1, 0, scope).unwrap();
        let (id, number) = h.split_once('.').unwrap();
        assert_eq!(number, "1");
        // The same number under another table id, and shapes that are no handle at all.
        let other = format!("{:x}.{number}", u128::from_str_radix(id, 16).unwrap() ^ 1);
        for bad in [
            other.as_str(),
            number,
            "x",
            "-1",
            "",
            ".",
            "1.",
            ".1",
            "zz.1",
        ] {
            assert!(t.get(bad, 1, 0).is_none(), "{bad:?} is dead");
        }
        assert!(
            t.get(&h, 1, 0).is_some(),
            "refusing a wrong handle keeps the right one"
        );
    }

    #[test]
    fn a_table_that_ran_out_of_numbers_refuses_and_never_reuses_one() {
        let mut t = ScopeTable::default();
        let scope = Scope::trusted_local(&json!({}));
        t.next = u64::MAX - 1;
        let last = t.insert(1, 0, scope.clone()).unwrap();
        assert!(last.ends_with(&format!(".{}", u64::MAX)));
        assert_eq!(t.insert(1, 0, scope).unwrap_err().code, "permission_denied");
        assert!(
            t.get(&last, 1, 0).is_some(),
            "the last handle still names its session"
        );
    }

    #[test]
    fn the_table_is_bounded() {
        let mut t = ScopeTable::default();
        let scope = Scope::trusted_local(&json!({}));
        for _ in 0..MAX_SCOPES {
            t.insert(1, 0, scope.clone()).unwrap();
        }
        assert_eq!(
            t.insert(1, 0, scope.clone()).unwrap_err().code,
            "permission_denied"
        );
        // A close frees every slot.
        assert!(t.insert(1, 1, scope).is_ok());
    }

    #[test]
    fn only_a_refusal_drops_the_handle_a_store_fault_keeps_it() {
        let scope = Scope::trusted_local(&json!({}));
        let table = Mutex::new(ScopeTable::default());
        let handle = table.lock().unwrap().insert(1, 0, scope).unwrap();
        let live = |t: &Mutex<ScopeTable>| t.lock().unwrap().get(&handle, 1, 0).is_some();
        for code in ["store_io", "store_corrupt"] {
            let fault = Err(StoreError::new(code, "the disk failed"));
            assert_eq!(settle_check(&table, &handle, fault).unwrap_err().code, code);
            assert!(live(&table), "{code} keeps the handle for the next call");
        }
        assert!(settle_check(&table, &handle, Ok(())).is_ok());
        assert!(live(&table), "a live answer keeps it");
        assert_eq!(
            settle_check(&table, &handle, Err(refused()))
                .unwrap_err()
                .code,
            "permission_denied"
        );
        assert!(!live(&table), "a refusal drops it");
    }

    #[test]
    fn only_the_spelling_the_table_prints_names_a_session() {
        let mut t = ScopeTable::default();
        let scope = Scope::trusted_local(&json!({}));
        let h = t.insert(1, 0, scope).unwrap();
        let (id, number) = h.split_once('.').unwrap();
        for bad in [
            format!("{id}.0{number}"),
            format!("{id}.00{number}"),
            format!("{id}.+{number}"),
            format!("0{id}.{number}"),
            format!("+{id}.{number}"),
            format!("{}.{number}", id.to_uppercase()),
        ] {
            assert!(t.get(&bad, 1, 0).is_none(), "{bad:?} is not the handle");
            t.forget(&bad);
        }
        assert!(
            t.get(&h, 1, 0).is_some(),
            "no other spelling resolved or released it"
        );
        assert!(t.get(&format!("{id}.{number}"), 1, 0).is_some());
    }

    #[test]
    fn a_thousand_tables_of_one_image_have_a_thousand_different_ids() {
        let ids: std::collections::HashSet<u128> = (0..1000).map(|_| table_id()).collect();
        assert_eq!(ids.len(), 1000);
        assert_eq!(
            (0..1000)
                .map(mix)
                .collect::<std::collections::HashSet<_>>()
                .len(),
            1000,
            "the mixer never merges two inputs"
        );
    }
}
