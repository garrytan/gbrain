//! How a store result becomes a JavaScript value when it names `__proto__`.
//!
//! napi-rs builds a JavaScript object from a JSON object with `napi_set_property`, which is an
//! assignment: for the key `__proto__` that calls the setter `Object.prototype` inherits, so the
//! member is dropped (or becomes the prototype), where `JSON.parse` and PGLite keep it as an own
//! data property. JSON that a brain stores (raw data, frontmatter, metadata) can name any key, so
//! `Encoded` checks the result once and, only when some object in it has that key, builds the whole
//! tree with `napi_define_properties`, which creates own data properties whatever the name. Every
//! other result takes napi-rs's own conversion unchanged.

use napi::bindgen_prelude::{Array, Either, JsObjectValue, Object, ToNapiValue, Unknown};
use napi::{Env, JsValue, Property, PropertyAttributes, Status, sys};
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
        if names_proto(&val.0)
            && let Some(own) = own_container(&Env::from_raw(env), &val.0, MAX_DEPTH)?
        {
            return Ok(own.raw());
        }
        // SAFETY: `env` is the live environment napi-rs passed to this call, and this is
        // napi-rs's own conversion of the value.
        unsafe { Value::to_napi_value(env, val.0) }
    }
}

/// An array element or member value: a container built here, or a scalar napi-rs converts.
type Member<'env, 'v> = Either<Unknown<'env>, &'v Value>;

/// `value` built here when it is an array or object; `None` for a scalar.
fn own_container<'env>(
    env: &'env Env,
    value: &Value,
    depth: u32,
) -> napi::Result<Option<Unknown<'env>>> {
    match value {
        Value::Array(items) => own_array(env, items, depth).map(Some),
        Value::Object(map) => own_object(env, map, depth).map(Some),
        _ => Ok(None),
    }
}

fn member<'env, 'v>(
    env: &'env Env,
    value: &'v Value,
    depth: u32,
) -> napi::Result<Member<'env, 'v>> {
    Ok(match own_container(env, value, depth)? {
        Some(own) => Either::A(own),
        None => Either::B(value),
    })
}

fn too_deep() -> napi::Error {
    napi::Error::new(
        Status::GenericFailure,
        "a result is nested deeper than the binding converts",
    )
}

fn own_array<'env>(env: &'env Env, items: &[Value], depth: u32) -> napi::Result<Unknown<'env>> {
    let depth = depth.checked_sub(1).ok_or_else(too_deep)?;
    let elements = items
        .iter()
        .map(|item| member(env, item, depth))
        .collect::<napi::Result<Vec<_>>>()?;
    Ok(Array::from_vec(env, elements)?.to_unknown())
}

/// `napi_define_properties` (through `define_properties`) creates own data properties whatever the
/// key, where an assignment of `__proto__` would call the inherited setter.
fn own_object<'env>(
    env: &'env Env,
    map: &Map<String, Value>,
    depth: u32,
) -> napi::Result<Unknown<'env>> {
    let depth = depth.checked_sub(1).ok_or_else(too_deep)?;
    let mut object = Object::new(env)?;
    let properties = map
        .iter()
        .map(|(key, item)| {
            Property::new()
                .with_name(env, key.as_str())?
                .with_napi_value(env, member(env, item, depth)?)
                .map(|property| {
                    property.with_property_attributes(
                        PropertyAttributes::Writable
                            | PropertyAttributes::Enumerable
                            | PropertyAttributes::Configurable,
                    )
                })
        })
        .collect::<napi::Result<Vec<_>>>()?;
    object.define_properties(&properties)?;
    Ok(object.to_unknown())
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
