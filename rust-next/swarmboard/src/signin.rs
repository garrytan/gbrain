//! Who is calling. The transport hands over what the caller presented and gets
//! a [`Caller`] back; what the caller may do is decided by the store, inside
//! the transaction of each verb. Another way to sign in replaces only this file.

use crate::store::{Caller, Outcome, Refusal, Store};
use sha2::{Digest, Sha256};
use std::fmt::Write as _;
use std::sync::Arc;

pub trait SignIn: Send + Sync {
    /// `authorization` is the HTTP header of the same name, if there was one.
    fn identify(&self, authorization: Option<&str>) -> Outcome<Caller>;
}

const TOKEN_PREFIX: &str = "gbrain_sb_";

/// One long random token per agent. The board only ever sees its fingerprint
/// when a login is created, and compares fingerprints afterwards.
pub struct TokenSignIn(pub Arc<Store>);

impl SignIn for TokenSignIn {
    fn identify(&self, authorization: Option<&str>) -> Outcome<Caller> {
        let token = authorization
            .and_then(|header| header.split_once(' '))
            .filter(|(scheme, _)| scheme.eq_ignore_ascii_case("bearer"))
            .map(|(_, token)| token.trim())
            .filter(|token| token.starts_with(TOKEN_PREFIX))
            .ok_or_else(Refusal::signed_out)?;
        self.0.caller_by_fingerprint(&fingerprint(token))
    }
}

pub fn new_token() -> String {
    let mut random = [0_u8; 32];
    getrandom::fill(&mut random).expect("the system has no random numbers");
    format!("{TOKEN_PREFIX}{}", hex(&random))
}

pub fn fingerprint(token: &str) -> String {
    hex(&Sha256::digest(token.as_bytes()))
}

pub(crate) fn hex(bytes: &[u8]) -> String {
    bytes.iter().fold(String::new(), |mut out, byte| {
        write!(out, "{byte:02x}").expect("writing to a string");
        out
    })
}
