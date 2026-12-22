//! The record store of the native engine: one encrypted row for each record, in redb, behind a log that confirms saves.
//!
//! - A checkpoint writes what changed since the last one, not the brain.
//! - `access::Access::may_read` is the one place that decides who reads a page.
//! - A purge erases a key, which makes the page unreadable in every copy of the rows. `keys` and `backup` say how the keys are kept.
#![forbid(unsafe_code)]

pub mod access;
pub mod backup;
pub mod disk;
pub mod engine;
pub mod keys;
pub mod rows;
pub mod store;
