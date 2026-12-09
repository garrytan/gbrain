//! Facts read pages: the allowlisted pair facts -> pages.
use crate::pages::{self, PageRecord};

pub struct FactRecord;

pub fn page_of(_: &FactRecord) -> Option<PageRecord> {
    for _n in 0..crate::pages::count() {}
    let _ = pages::count();
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn reads() {
        assert!(page_of(&FactRecord).is_none());
    }
}
