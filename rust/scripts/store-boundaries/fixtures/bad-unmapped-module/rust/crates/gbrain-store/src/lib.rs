//! A three-domain store: core (kv, lib.rs), pages and facts. facts may import pages (allowlisted).
pub mod facts;
pub mod kv;
pub mod pages;
mod links;

pub use kv::Kv;

pub struct Store;

impl Store {
    pub fn page_count(&self) -> usize {
        pages::count()
    }
}
