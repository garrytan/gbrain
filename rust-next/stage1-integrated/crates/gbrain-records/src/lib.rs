//! The record store of the native engine: one row for each record in one redb file, behind a small log that confirms saves.
//!
//! - Every page has a permanent number, and everything on it or about it goes by that number.
//! - The owner decides who gets in, and whoever is in reads the sources he was given, except what is marked private.
//!   What is on a page is read by whoever reads the page.
//! - A purge removes a page's text and what the brain made from it. Copies made earlier may still hold the text.
#![forbid(unsafe_code)]

pub mod access;
pub mod backup;
pub mod backups;
pub mod beside;
mod change;
pub use change::date_and_time;
pub mod disk;
pub mod engine;
mod facts;
pub mod files;
pub mod follow;
mod goes_along;
pub mod load;
mod log;
mod made_from;
mod names;
mod private_texts;
pub mod reads;
pub mod rebuild;
pub mod reload;
pub mod rows;
mod saved;
pub mod slug;
pub mod store;
pub mod trust;
pub mod withdrawals;

pub use load::row_num;
pub use log::FILES as LOGS;
