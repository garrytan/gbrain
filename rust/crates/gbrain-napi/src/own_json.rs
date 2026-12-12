//! How a store result becomes a JavaScript value when it names `__proto__`.
//!
//! napi-rs builds a JavaScript object from a JSON object with `napi_set_property`, which is an
//! assignment: for the key `__proto__` that calls the setter `Object.prototype` inherits, so the
//! member is dropped (or becomes the prototype), where `JSON.parse` and PGLite keep it as an own
//! data property. JSON that a brain stores (raw data, frontmatter, metadata) can name any key, so
//! `Encoded` checks the result once and, only when some object in it has that key, builds the whole
//! tree with `napi_define_properties`, which creates own data properties whatever the name. Every
//! other result takes napi-rs's own conversion unchanged.

use napi::bindgen_prelude::ToNapiValue;
use napi::{Status, sys};
use serde_json::{Map, Value};

/// The nesting depth napi-rs allows when it converts a JSON value (the `serde_json` parse limit).
const MAX_DEPTH: u32 = 128;
const PROTO: &str = "__proto__";

/// A store result, converted to JavaScript with every object member kept as an own data property.
pub(crate) struct Encoded(pub(crate) Value);

/// True when some object in `value` has a member named `__proto__`. Walks with its own stack, so a
/// deep value cannot overflow the thread's.
fn names_proto(value: &Value) -> bool {
    let mut pending = vec![value];
    while let Some(next) = pending.pop() {
        match next {
            Value::Array(items) => pending.extend(items),
            Value::Object(map) => {
                if map.contains_key(PROTO) {
                    return true;
                }
                pending.extend(map.values());
            }
            _ => {}
        }
    }
    false
}

impl ToNapiValue for Encoded {
    unsafe fn to_napi_value(env: sys::napi_env, val: Self) -> napi::Result<sys::napi_value> {
        if names_proto(&val.0) {
            // SAFETY: `env` is the live environment napi-rs passed to this call.
            unsafe { own_value(env, &val.0, MAX_DEPTH) }
        } else {
            // SAFETY: as above; this is napi-rs's own conversion of the same value.
            unsafe { Value::to_napi_value(env, val.0) }
        }
    }
}

/// `value` as a JavaScript value; scalars go through napi-rs, containers are built here.
unsafe fn own_value(
    env: sys::napi_env,
    value: &Value,
    depth: u32,
) -> napi::Result<sys::napi_value> {
    match value {
        // SAFETY: each arm passes on the caller's live `env`, which this function's contract requires.
        Value::Array(items) => unsafe { own_array(env, items, depth) },
        // SAFETY: as above.
        Value::Object(map) => unsafe { own_object(env, map, depth) },
        // SAFETY: as above.
        scalar => unsafe { <&Value as ToNapiValue>::to_napi_value(env, scalar) },
    }
}

fn check(status: sys::napi_status, what: &str) -> napi::Result<()> {
    if status == sys::Status::napi_ok {
        Ok(())
    } else {
        Err(napi::Error::new(
            Status::GenericFailure,
            format!("{what} failed with status {status}"),
        ))
    }
}

fn too_deep() -> napi::Error {
    napi::Error::new(
        Status::GenericFailure,
        "a result is nested deeper than the binding converts",
    )
}

unsafe fn own_array(
    env: sys::napi_env,
    items: &[Value],
    depth: u32,
) -> napi::Result<sys::napi_value> {
    let depth = depth.checked_sub(1).ok_or_else(too_deep)?;
    let mut array = std::ptr::null_mut();
    check(
        // SAFETY: `env` is live and `array` is a valid local out pointer.
        unsafe { sys::napi_create_array_with_length(env, items.len(), &mut array) },
        "creating an array",
    )?;
    for (index, item) in items.iter().enumerate() {
        // SAFETY: `env` is the caller's live environment.
        let element = unsafe { own_value(env, item, depth)? };
        check(
            // SAFETY: `array` and `element` are live handles created in this scope with `env`.
            unsafe { sys::napi_set_element(env, array, index as u32, element) },
            "setting an array element",
        )?;
    }
    Ok(array)
}

unsafe fn own_object(
    env: sys::napi_env,
    map: &Map<String, Value>,
    depth: u32,
) -> napi::Result<sys::napi_value> {
    let depth = depth.checked_sub(1).ok_or_else(too_deep)?;
    let mut object = std::ptr::null_mut();
    check(
        // SAFETY: `env` is live and `object` is a valid local out pointer.
        unsafe { sys::napi_create_object(env, &mut object) },
        "creating an object",
    )?;
    for (key, item) in map {
        // SAFETY: `env` is the caller's live environment.
        let value = unsafe { own_value(env, item, depth)? };
        let mut name = std::ptr::null_mut();
        check(
            // SAFETY: `key` is valid UTF-8 of exactly `key.len()` bytes that outlives the call, and
            // `name` is a valid local out pointer.
            unsafe {
                sys::napi_create_string_utf8(
                    env,
                    key.as_ptr().cast(),
                    key.len() as isize,
                    &mut name,
                )
            },
            "creating a property name",
        )?;
        let property = sys::napi_property_descriptor {
            utf8name: std::ptr::null(),
            name,
            method: None,
            getter: None,
            setter: None,
            value,
            attributes: sys::PropertyAttributes::writable
                | sys::PropertyAttributes::enumerable
                | sys::PropertyAttributes::configurable,
            data: std::ptr::null_mut(),
        };
        check(
            // SAFETY: `object` is the live object created above, and `property` is one initialized
            // descriptor whose `name` and `value` are live handles.
            unsafe { sys::napi_define_properties(env, object, 1, &property) },
            "defining a property",
        )?;
    }
    Ok(object)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn finds_a_proto_member_at_any_depth() {
        assert!(names_proto(&json!({ "__proto__": 1 })));
        assert!(names_proto(
            &json!({ "a": [{ "b": { "__proto__": "x" } }] })
        ));
        assert!(!names_proto(
            &json!({ "a": ["__proto__"], "constructor": 1, "toString": 2 })
        ));
        assert!(!names_proto(&json!([1, null, "x"])));
    }
}
