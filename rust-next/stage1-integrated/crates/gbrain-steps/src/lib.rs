//! Finds the other names that people and things go by, and keeps the rules for names, days and reranking.
//!
//! **A `View` is one caller at one moment, and everything it returns, that caller may read.** Nothing here has another way to reach a brain, so
//! a page the caller can't read can't give a name or change one.
//!
//! Nothing here reads what a question asks for. The agent does that, and passes types, dates and names as arguments.

#![forbid(unsafe_code)]

pub mod called;
pub mod day;
pub mod names;
pub mod rerank;
pub mod words;

use std::io;

pub use names::name_key;

#[derive(Clone, Debug, PartialEq)]
pub struct Page {
    pub number: u32,
    pub source: String,
    pub slug: String,
    pub title: String,
    pub aliases: Vec<String>,
}

/// One way to call a page.
#[derive(Clone, Debug, PartialEq)]
pub struct Name {
    pub page: u32,
    pub source: String,
    pub slug: String,
    /// The title, alias or slug ending as written.
    pub text: String,
    pub alias: bool,
}

pub trait View {
    /// None if it doesn't exist or the caller can't read it. The two look the same.
    fn page(&self, page: u32) -> io::Result<Option<Page>>;
    /// Live pages with this title, alias or slug ending. The key comes from `name_key`.
    fn named(&self, key: &str) -> io::Result<Vec<Name>>;
}
