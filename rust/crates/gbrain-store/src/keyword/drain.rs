//! The backlog drain: a store with concurrent writers that opens a brain one writer left with
//! many pending keyword records (`pending.rs`) moves them into the postings before its first
//! write, so no user write folds the whole backlog.

#[cfg(test)]
mod tests;
