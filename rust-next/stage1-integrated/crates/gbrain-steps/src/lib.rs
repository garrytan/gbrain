//! Finds the other names that people and things go by, and keeps the rules for names and days.
//!
//! **A `View` is one caller at one moment, and everything it returns, that caller may read.** Nothing here has another way to reach a brain, so
//! a page the caller can't read can't give a name or change one.
//!
//! Nothing here reads what a question asks for. The agent does that, and passes types, dates and names as arguments.

#![forbid(unsafe_code)]

pub mod called;
pub mod day;
pub mod names;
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

/// That a page has a name, without the name itself.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Has {
    pub page: u32,
    pub alias: bool,
    /// `names::spelling` of the name as written.
    pub spelling: u32,
}

pub trait View {
    /// None if it doesn't exist or the caller can't read it. The two look the same.
    fn page(&self, page: u32) -> io::Result<Option<Page>>;
    /// Live pages with this title, alias or slug ending, by their numbers. The key comes from `name_key`. In a big brain that can be thousands of
    /// pages, so none of them is read.
    fn having(&self, key: &str) -> io::Result<Vec<Has>>;
    /// The names of this page that have the key, read from the page.
    fn named(&self, key: &str, page: u32) -> io::Result<Vec<Name>>;
    /// The first `most` of these pages, by source and slug.
    fn first(&self, pages: Vec<u32>, most: usize) -> io::Result<Vec<u32>>;
}
