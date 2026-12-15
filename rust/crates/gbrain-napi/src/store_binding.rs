//! The store as an addon class. `Brain` owns at most one open brain and runs every call on the
//! worker pool it was built with, so the JavaScript thread only queues work and settles results.
//!
//! Rules every method follows (the contract is documented in `rust/README.md`):
//! - arguments are plain JSON-shaped values; results are plain JSON-shaped values, with `null`
//!   where PGLite returns null;
//! - the call returns a promise; a failure rejects with an `Error` whose `code` is one of the
//!   store codes in the README;
//! - a call made while the brain is closed rejects with `store_closed`.

use std::ptr;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use gbrain_store::{OpenOptions, Store, StoreError};
use napi::bindgen_prelude::{Object, ToNapiValue};
use napi::{Env, Status, sys};
use napi_derive::napi;
use serde::Serialize;
use serde::de::DeserializeOwned;
use serde_json::{Map, Value};

use crate::binding::{Pool, spawn};
use crate::error::TaskError;
use crate::pool;
use crate::store_bind::bind_into;

type Slot = Arc<Mutex<Option<Arc<Store>>>>;

/// How long `close` waits for calls already running before it reports `store_io`.
const CLOSE_WAIT: Duration = Duration::from_secs(30);

pub(crate) fn task_error(error: StoreError) -> TaskError {
    TaskError::new(error.code, error.message)
}

/// Runs one store call for a member and encodes its result as JSON for JavaScript (`Brain::run`),
/// on the pool thread inside the task's panic boundary (`error::guard`). On a bound transaction
/// that has ended (`store_closed`) or that a panic left rollback-only (`invalid_state`, "the
/// transaction is aborted: ..."), the member does not run: a member that answers from memory
/// (`getBrainIdentity`, the cycle listing's instant) is refused like one that reads a record, as
/// PGLite and Postgres refuse every statement there. A panic in the member, or while its result is
/// encoded, leaves a bound transaction rollback-only before it goes on to the boundary: a statement
/// the member ran before the panic has merged, and nothing after the panic may commit it
/// (`Store::abort_after_panic`, memory only).
pub(crate) fn call_store_encoded<T: Serialize>(
    store: &Store,
    work: impl FnOnce(&Store) -> Result<T, StoreError>,
) -> Result<Value, TaskError> {
    call_store_encoded_unchecked(store, |s| {
        s.check_transaction()?;
        work(s)
    })
}

/// `call_store_encoded` without the transaction check, for the members that end a transaction or
/// its context and so must run on an aborted or ended one: `rollbackTransaction` and
/// `clearWriteTrust` (`Brain::run_unchecked`).
pub(crate) fn call_store_encoded_unchecked<T: Serialize>(
    store: &Store,
    work: impl FnOnce(&Store) -> Result<T, StoreError>,
) -> Result<Value, TaskError> {
    guarded(store, || {
        let value = work(store).map_err(task_error)?;
        serde_json::to_value(value).map_err(|e| {
            TaskError::new(
                gbrain_store::error::STORE_CORRUPT,
                format!("a result could not be encoded: {e}"),
            )
        })
    })
}

/// Runs `work`; on a panic, marks a bound transaction rollback-only and goes on unwinding.
fn guarded<T>(store: &Store, work: impl FnOnce() -> Result<T, TaskError>) -> Result<T, TaskError> {
    match std::panic::catch_unwind(std::panic::AssertUnwindSafe(work)) {
        Ok(result) => result,
        Err(payload) => {
            store.abort_after_panic();
            std::panic::resume_unwind(payload)
        }
    }
}

/// Decodes a JSON argument. `null` and a missing argument are the same thing.
pub(crate) fn arg<T: DeserializeOwned + Default>(
    value: Option<Value>,
    what: &str,
) -> Result<T, StoreError> {
    match value {
        None | Some(Value::Null) => Ok(T::default()),
        Some(value) => {
            serde_json::from_value(value).map_err(|e| StoreError::invalid(format!("{what}: {e}")))
        }
    }
}

/// Like `arg`, for an argument that must be given.
pub(crate) fn required<T: DeserializeOwned>(value: Value, what: &str) -> Result<T, StoreError> {
    serde_json::from_value(value).map_err(|e| StoreError::invalid(format!("{what}: {e}")))
}

/// A JSON object argument, taken as napi built it. Not decoded again: serde_json's generic Value
/// visitor would read a nested `$serde_json::private::RawValue` key as its raw-value transport.
pub(crate) fn required_object(value: Value, what: &str) -> Result<Map<String, Value>, StoreError> {
    match value {
        Value::Object(map) => Ok(map),
        _ => Err(StoreError::invalid(format!(
            "{what}: expected a JSON object"
        ))),
    }
}

/// Declares a `#[napi] impl Brain` block whose methods each decode one required JSON argument
/// struct via [`required`] and forward it to the same-named [`Store`] method on the worker pool
/// via [`Brain::run`].
///
/// Transaction (`families/transactions.rs`), trust/authorization (`families/write_trust.rs`,
/// `families/access_*.rs`), and custom multi-argument bindings remain bespoke and must not use
/// this macro.
macro_rules! brain_required_args_methods {
    (
        $(
            $(#[doc = $doc:expr])*
            $method:ident($arg:ty, $label:literal);
        )*
    ) => {
        #[::napi_derive::napi]
        impl Brain {
            $(
                $(#[doc = $doc])*
                #[napi]
                pub fn $method<'env>(
                    &self,
                    env: &'env ::napi::Env,
                    args: ::serde_json::Value,
                ) -> ::napi::Result<::napi::bindgen_prelude::Object<'env>> {
                    self.run(env, move |s| {
                        let a: $arg = $crate::store_binding::required(args, $label)?;
                        s.$method(&a)
                    })
                }
            )*
        }
    };
}
pub(crate) use brain_required_args_methods;

/// Options for `Brain#open`.
#[napi(object)]
pub struct BrainOpenOptions {
    /// What a fresh brain stores as config `version` (the TypeScript `LATEST_SCHEMA_VERSION`).
    pub schema_version: Option<u32>,
    /// Recorded in `FORMAT` when the brain is created.
    pub created_by: Option<String>,
    /// Opt-in: let many write transactions run at once. Off unless this is true or
    /// `GBRAIN_RUST_CONCURRENT_WRITES=1` is set.
    pub concurrent_writes: Option<bool>,
    /// The embedding identity a fresh brain records as config `embedding_model` and
    /// `embedding_dimensions`, resolved by the caller the way the SQL engines resolve it.
    pub embedding_model: Option<String>,
    pub embedding_dimensions: Option<u32>,
    /// What a fresh brain records as config `chunk_strategy`.
    pub chunk_strategy: Option<String>,
    /// A fresh brain records the write gate's scan baseline under this detector version (the
    /// TypeScript `WRITE_GATE_DETECTOR_VERSION`).
    pub write_gate_detector_version: Option<u32>,
    /// False: the directory must already hold a brain; nothing is created and the open rejects `store_missing`.
    /// Absent or true creates a missing brain, as before.
    pub create_missing: Option<bool>,
    /// Leave a store that holds a seed record at the format number it has, instead of moving it to the seeded-store
    /// number (`OpenOptions::keep_seed_format`). The shadow seed passes it when it opens a store it may resume.
    pub keep_seed_format: Option<bool>,
}

#[napi]
pub struct Brain {
    pool: pool::Pool,
    slot: Slot,
    /// Bumped by every `close`. An `open` still queued when `close` is called sees a newer value
    /// and refuses, so a close never resolves while a queued open can still take the brain's lock.
    closes: Arc<AtomicU64>,
    /// True while a `bind` on this handle is running, so a second one is refused at once.
    binding: Arc<AtomicBool>,
}

impl Brain {
    /// Runs `work` on the pool against the open store. The store handle is taken now, on the
    /// calling thread, so calls run against the brain that was open when they were made. On a
    /// bound transaction that has ended or is rollback-only, `work` does not run
    /// (`call_store_encoded`).
    pub(crate) fn run<'env, T: Serialize + Send + 'static>(
        &self,
        env: &'env Env,
        work: impl FnOnce(&Store) -> Result<T, StoreError> + Send + 'static,
    ) -> napi::Result<Object<'env>> {
        self.run_with(env, work, call_store_encoded)
    }

    /// `run` without the transaction check, for `rollbackTransaction` and `clearWriteTrust`.
    pub(crate) fn run_unchecked<'env, T: Serialize + Send + 'static>(
        &self,
        env: &'env Env,
        work: impl FnOnce(&Store) -> Result<T, StoreError> + Send + 'static,
    ) -> napi::Result<Object<'env>> {
        self.run_with(env, work, call_store_encoded_unchecked)
    }

    fn run_with<'env, T: Serialize + Send + 'static, W>(
        &self,
        env: &'env Env,
        work: W,
        call: fn(&Store, W) -> Result<Value, TaskError>,
    ) -> napi::Result<Object<'env>>
    where
        W: FnOnce(&Store) -> Result<T, StoreError> + Send + 'static,
    {
        let store = self.slot.lock().unwrap_or_else(|e| e.into_inner()).clone();
        spawn(env, &self.pool, move || {
            let store = store.ok_or_else(|| {
                TaskError::new(gbrain_store::error::STORE_CLOSED, "the brain is not open")
            })?;
            call(&store, work).map(StoreResult)
        })
    }

    /// The open store, taken now on the calling thread; `None` when the handle is closed.
    pub(crate) fn current(&self) -> Option<Arc<Store>> {
        self.slot.lock().unwrap_or_else(|e| e.into_inner()).clone()
    }

    /// Runs `open` on this handle's pool and makes the store it returns this handle's store: how a
    /// handle comes to run on a store bound to a transaction (`families/transactions.rs`). Rejects
    /// `invalid_state` when this handle is already open or binding, and `store_closed` when `close`
    /// was called on it after the bind was queued. `run` then works unchanged. The wait inside
    /// `open` does not hold the handle's slot (`store_bind.rs`).
    pub(crate) fn bind<'env>(
        &self,
        env: &'env Env,
        open: impl FnOnce() -> Result<Store, StoreError> + Send + 'static,
    ) -> napi::Result<Object<'env>> {
        let slot = self.slot.clone();
        let binding = self.binding.clone();
        let closes = self.closes.clone();
        let closes_at_call = closes.load(Ordering::SeqCst);
        spawn(env, &self.pool, move || {
            bind_into(&slot, &binding, &closes, closes_at_call, open)
        })
    }
}

#[napi]
impl Brain {
    /// `new Brain(pool)`. The brain is closed until `open` resolves.
    #[napi(constructor)]
    pub fn new(pool: &Pool) -> Self {
        Self {
            pool: pool.pool.clone(),
            slot: Arc::new(Mutex::new(None)),
            closes: Arc::new(AtomicU64::new(0)),
            binding: Arc::new(AtomicBool::new(false)),
        }
    }

    /// True while a brain is open on this handle.
    #[napi(getter)]
    pub fn is_open(&self) -> bool {
        self.slot
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .is_some()
    }

    /// `open(path, options?)`: opens the brain in directory `path` (created when empty) and
    /// resolves `{ brain_id, format_version, schema_version, created }`.
    ///
    /// Rejects `store_locked` when another handle or process owns the brain, `format_unknown` for
    /// a format this build does not read, `invalid_state` when this handle is already open, and
    /// `store_closed` when `close` was called on this handle before the open ran.
    #[napi]
    pub fn open<'env>(
        &self,
        env: &'env Env,
        path: String,
        options: Option<BrainOpenOptions>,
    ) -> napi::Result<Object<'env>> {
        let slot = self.slot.clone();
        let closes = self.closes.clone();
        let closes_at_call = closes.load(Ordering::SeqCst);
        spawn(env, &self.pool, move || {
            let mut opts = OpenOptions {
                engine_abi: crate::ENGINE_ABI,
                catalog_version: crate::CATALOG_VERSION,
                concurrent_writes: std::env::var("GBRAIN_RUST_CONCURRENT_WRITES")
                    .is_ok_and(|v| v == "1"),
                ..OpenOptions::default()
            };
            if let Some(options) = options {
                if let Some(on) = options.concurrent_writes {
                    opts.concurrent_writes = on;
                }
                if let Some(v) = options.schema_version {
                    opts.schema_version = v;
                }
                if let Some(by) = options.created_by {
                    opts.created_by = by;
                }
                if let Some(model) = options.embedding_model {
                    opts.initial_config.push(("embedding_model".into(), model));
                }
                if let Some(dims) = options.embedding_dimensions {
                    opts.initial_config
                        .push(("embedding_dimensions".into(), dims.to_string()));
                }
                if let Some(strategy) = options.chunk_strategy {
                    opts.initial_config
                        .push(("chunk_strategy".into(), strategy));
                }
                opts.write_gate_detector_version = options.write_gate_detector_version;
                if let Some(create) = options.create_missing {
                    opts.create_missing = create;
                }
                opts.keep_seed_format = options.keep_seed_format.unwrap_or(false);
            }
            // Holding the slot while opening makes a second `open` on this handle wait, then see
            // the brain open.
            let mut guard = slot.lock().unwrap_or_else(|e| e.into_inner());
            // `close` bumps the counter before it takes the slot lock, so a close called after this
            // open was queued is seen here, or else waits for this open and releases what it opened.
            if closes.load(Ordering::SeqCst) != closes_at_call {
                return Err(TaskError::new(
                    gbrain_store::error::STORE_CLOSED,
                    "the brain was closed before it opened",
                ));
            }
            if guard.is_some() {
                return Err(TaskError::new(
                    gbrain_store::error::INVALID_STATE,
                    "this handle already has a brain open; close it first",
                ));
            }
            let store = Store::open_dir(std::path::Path::new(&path), opts).map_err(task_error)?;
            let info = serde_json::to_value(store.info())
                .map_err(|e| TaskError::new(gbrain_store::error::STORE_CORRUPT, e.to_string()))?;
            *guard = Some(Arc::new(store));
            Ok(info)
        })
    }

    /// `close()`: waits for calls already running, then releases the brain and its lock. Resolves
    /// `undefined`; closing a closed handle is a no-op. An `open` queued before the close and not
    /// yet run rejects `store_closed` and opens nothing.
    #[napi]
    pub fn close<'env>(&self, env: &'env Env) -> napi::Result<Object<'env>> {
        self.closes.fetch_add(1, Ordering::SeqCst);
        let taken = self.slot.lock().unwrap_or_else(|e| e.into_inner()).take();
        spawn(env, &self.pool, move || {
            let Some(mut store) = taken else {
                return Ok(());
            };
            let deadline = Instant::now() + CLOSE_WAIT;
            loop {
                match Arc::try_unwrap(store) {
                    Ok(owned) => {
                        owned.close();
                        return Ok(());
                    }
                    Err(shared) => {
                        if Instant::now() > deadline {
                            return Err(TaskError::new(
                                gbrain_store::error::STORE_IO,
                                "calls were still running 30 seconds after close",
                            ));
                        }
                        store = shared;
                        std::thread::sleep(Duration::from_millis(1));
                    }
                }
            }
        })
    }

    /// `info()`: `{ brain_id, format_version, schema_version, created }` of the open brain.
    #[napi]
    pub fn info<'env>(&self, env: &'env Env) -> napi::Result<Object<'env>> {
        self.run(env, |store| Ok(store.info().clone()))
    }
}

/// Test-only probe of the result conversion, compiled only with the `binding-probes` feature (never in the
/// release addon, `rust/scripts/build.ts` builds without features). Parity tests use it to send a row of a
/// given shape, whose write origin nests `depth` containers deep, through the exact result path every
/// store member takes (`Brain::run`, then the conversion to a JavaScript value), with no store read or
/// write. It covers the records the store refuses a deep origin on, so no member can return one.
#[cfg(feature = "binding-probes")]
#[napi]
impl Brain {
    /// `probeResultConversion(rowJson, originKey, depth, asList)`: resolves `rowJson` (a JSON object)
    /// with `write_origin` set to `{ [originKey]: <depth - 1 arrays around 0> }`, inside a one-item
    /// array when `asList` is true.
    #[napi]
    pub fn probe_result_conversion<'env>(
        &self,
        env: &'env Env,
        row_json: String,
        origin_key: String,
        depth: u32,
        as_list: bool,
    ) -> napi::Result<Object<'env>> {
        self.run(env, move |_store| {
            let mut row: Map<String, Value> = serde_json::from_str(&row_json)
                .map_err(|e| StoreError::invalid(format!("probeResultConversion row: {e}")))?;
            let mut inner = Value::from(0);
            for _ in 1..depth {
                inner = Value::Array(vec![inner]);
            }
            let mut origin = Map::new();
            origin.insert(origin_key, inner);
            row.insert("write_origin".to_owned(), Value::Object(origin));
            let row = Value::Object(row);
            Ok(if as_list {
                Value::Array(vec![row])
            } else {
                row
            })
        })
    }
}

/// A returned row or list can push an accepted write origin past napi's JSON depth limit.
/// Keep the encoded value until conversion succeeds; the store call may already have committed.
struct StoreResult(Value);

fn is_json_depth_error(status: Status, reason: &str) -> bool {
    status == Status::InvalidArg && reason == "Exceeded maximum JSON nesting depth"
}

impl ToNapiValue for StoreResult {
    unsafe fn to_napi_value(env: sys::napi_env, val: Self) -> napi::Result<sys::napi_value> {
        // SAFETY: The deferred invokes this conversion on the JS thread with a live environment.
        match unsafe { <&Value>::to_napi_value(env, &val.0) } {
            Err(error) if is_json_depth_error(error.status, &error.reason) => {
                // SAFETY: Still in the same JS callback and handle scope.
                unsafe { parse_deep_result(env, &val.0) }
            }
            result => result,
        }
    }
}

/// napi's budget of JSON values for one conversion (`MAX_JSON_NODES`, napi-3.16.2 `js_values/serde.rs`).
const MAX_JSON_VALUES: usize = 1_000_000;

/// napi converts a result depth first in key order and stops at whichever limit it meets first, so a
/// result both too deep and too wide reaches the fallback only when its deep branch comes first. The
/// fallback applies the same value budget, with napi's own error, so the outcome never depends on key order.
fn check_value_count(value: &Value) -> napi::Result<()> {
    let too_many = || {
        napi::Error::new(
            Status::InvalidArg,
            "Exceeded maximum JSON value count".to_owned(),
        )
    };
    let mut remaining = MAX_JSON_VALUES;
    let mut pending = vec![value];
    while let Some(node) = pending.pop() {
        if remaining == 0 {
            return Err(too_many());
        }
        remaining -= 1;
        match node {
            Value::Array(items) => pending.extend(items),
            Value::Object(map) => pending.extend(map.values()),
            _ => continue,
        }
        // Every pending value takes at least one more slot of the budget.
        if pending.len() > remaining {
            return Err(too_many());
        }
    }
    Ok(())
}

fn fallback_text(value: &Value) -> napi::Result<String> {
    serde_json::to_string(value)
        .map_err(|e| napi::Error::from_reason(format!("Could not serialize store result: {e}")))
}

#[cold]
unsafe fn parse_deep_result(env: sys::napi_env, value: &Value) -> napi::Result<sys::napi_value> {
    check_value_count(value)?;
    let text = fallback_text(value)?;

    // SAFETY: `env` is live on the JS thread. Handles stay in this scope, each out pointer
    // is writable, and the input buffers live through the calls that read them.
    unsafe {
        let check = |status: sys::napi_status, operation: &str| -> napi::Result<()> {
            if status == sys::Status::napi_ok {
                return Ok(());
            }
            // A property getter or JSON.parse may have thrown. Take that exception off the
            // environment and reject with the thrown value itself, unchanged.
            let mut pending = false;
            let looked = sys::napi_is_exception_pending(env, &mut pending);
            if looked == sys::Status::napi_ok && pending {
                let mut exception = ptr::null_mut();
                let cleared = sys::napi_get_and_clear_last_exception(env, &mut exception);
                if cleared != sys::Status::napi_ok {
                    return Err(napi::Error::new(
                        Status::from(cleared),
                        format!("Could not clear exception after {operation} failed"),
                    ));
                }
                return Err(napi::Error::from_unknown_without_coercion(
                    napi::Unknown::from_raw_unchecked(env, exception),
                ));
            }
            Err(napi::Error::new(
                Status::from(status),
                format!("{operation} failed while converting a deep store result"),
            ))
        };

        let mut global = ptr::null_mut();
        check(
            sys::napi_get_global(env, &mut global),
            "Getting the global object",
        )?;
        let mut json = ptr::null_mut();
        check(
            sys::napi_get_named_property(env, global, c"JSON".as_ptr(), &mut json),
            "Getting global JSON",
        )?;
        let mut parse = ptr::null_mut();
        check(
            sys::napi_get_named_property(env, json, c"parse".as_ptr(), &mut parse),
            "Getting JSON.parse",
        )?;
        let mut arg = ptr::null_mut();
        check(
            sys::napi_create_string_utf8(env, text.as_ptr().cast(), text.len() as isize, &mut arg),
            "Creating JSON text",
        )?;
        let mut parsed = ptr::null_mut();
        check(
            sys::napi_call_function(env, json, parse, 1, &arg, &mut parsed),
            "JSON.parse",
        )?;

        // Only an object or array can hit the depth limit. Reject a replaced parser that
        // returns a primitive instead of silently resolving with text or undefined.
        let mut kind = 0;
        check(
            sys::napi_typeof(env, parsed, &mut kind),
            "Checking JSON.parse result",
        )?;
        if napi::ValueType::from(kind) != napi::ValueType::Object {
            return Err(napi::Error::from_reason(
                "JSON.parse did not return an object or array",
            ));
        }
        Ok(parsed)
    }
}

#[cfg(test)]
mod result_tests {
    use super::{
        MAX_JSON_VALUES, Map, Status, Value, check_value_count, fallback_text, is_json_depth_error,
    };

    #[test]
    fn only_the_exact_napi_depth_error_triggers_fallback() {
        let depth = "Exceeded maximum JSON nesting depth";
        assert!(is_json_depth_error(Status::InvalidArg, depth));
        assert!(!is_json_depth_error(Status::GenericFailure, depth));
        assert!(!is_json_depth_error(
            Status::InvalidArg,
            "Exceeded maximum JSON value count"
        ));
        assert!(!is_json_depth_error(
            Status::InvalidArg,
            "Exceeded maximum JSON nesting depth "
        ));
    }

    #[test]
    fn fallback_preserves_deep_origin_bytes_and_row_order() -> napi::Result<()> {
        for key in ["origin", "$serde_json::private::RawValue"] {
            let mut inner = Value::from(0);
            for _ in 1..128 {
                inner = Value::Array(vec![inner]);
            }
            let mut origin = Map::new();
            origin.insert(key.to_owned(), inner);
            let mut row = Map::new();
            row.insert("write_origin".to_owned(), Value::Object(origin));
            row.insert("id".to_owned(), Value::from(1));
            let rows = Value::Array(vec![Value::Object(row)]);

            let arrays = format!("{}0{}", "[".repeat(127), "]".repeat(127));
            assert_eq!(
                fallback_text(&rows)?,
                format!(r#"[{{"write_origin":{{"{key}":{arrays}}},"id":1}}]"#)
            );
        }
        Ok(())
    }

    fn zeros(count: usize) -> Value {
        Value::Array(vec![Value::from(0); count])
    }

    fn deep(levels: usize) -> Value {
        let mut inner = Value::from(0);
        for _ in 0..levels {
            inner = Value::Array(vec![inner]);
        }
        inner
    }

    fn rejected_as_too_many(value: &Value) -> bool {
        check_value_count(value).is_err_and(|e| {
            e.status == Status::InvalidArg && e.reason == "Exceeded maximum JSON value count"
        })
    }

    #[test]
    fn the_value_count_matches_napi_at_the_budget() {
        // An array is one value, each item another: napi accepts 1,000,000 values and refuses one more.
        assert!(check_value_count(&zeros(MAX_JSON_VALUES - 1)).is_ok());
        assert!(rejected_as_too_many(&zeros(MAX_JSON_VALUES)));
        assert!(check_value_count(&deep(200)).is_ok());
    }

    #[test]
    fn the_value_count_refuses_deep_and_wide_in_either_key_order() {
        let both = |first: (&str, Value), second: (&str, Value)| {
            let mut map = Map::new();
            map.insert(first.0.to_owned(), first.1);
            map.insert(second.0.to_owned(), second.1);
            Value::Array(vec![Value::Object(map)])
        };
        let deep_first = both(("d", deep(127)), ("ww", zeros(MAX_JSON_VALUES)));
        let wide_first = both(("w", zeros(MAX_JSON_VALUES)), ("dd", deep(127)));
        assert!(rejected_as_too_many(&deep_first));
        assert!(rejected_as_too_many(&wide_first));
    }
}
