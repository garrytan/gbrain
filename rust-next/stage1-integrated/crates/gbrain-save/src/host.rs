//! The brain behind the commands, with its refusals in the commands' words.

use crate::commands::name_taken;
use crate::{Refusal, Result};
use gbrain_git::Save;
use gbrain_records::access::{Access, Caller};
use gbrain_records::rows::Loose;
use gbrain_records::store::{self, Error, Store};
use gbrain_sources::{Brain, Known, Move, Newest, Now};
use serde_json::Value;
use std::cell::RefCell;

/// Pages with this title, alias or slug ending that the caller may read.
pub type Named<'a> = dyn Fn(&str, &Caller) -> Vec<u64> + 'a;
/// Looks once more whether the save is allowed, in the same step in which it is written.
pub(crate) type Check<'a> = dyn Fn(&Access) -> Result<()> + 'a;

#[derive(Clone, Copy)]
pub struct Host<'a> {
    pub brain: &'a Brain,
    pub named: &'a Named<'a>,
}

impl From<Error> for Refusal {
    fn from(e: Error) -> Self {
        let why = e.to_string();
        let (code, about) = why.split_once(": ").unwrap_or((&why, ""));
        let (code, message, suggestion) = match code {
            "changed_meanwhile" => ("changed_meanwhile", String::new(), String::new()),
            "source_not_found" => ("unknown_source", format!("Nothing can be saved or read there: {about}."), "Pass source_id for another source.".into()),
            "name_taken" if about.starts_with("a private page was") => return name_taken::<()>().unwrap_err(),
            // Of a page that goes to another source.
            "private_fact" if about.contains("Take the fact out") => ("visibility_not_applied", format!("{about}. Nothing was moved."), "Change the page with put_page, then move it.".into()),
            "git_waits" => ("writer_busy", format!("Git can't take the page into its new source now: {about}. Nothing was moved."), "Finish or commit in that source's folder what is in the way, then move the page again.".into()),
            "is_held" => ("revision_conflict", format!("A save of this page waits to be merged: {about}. Nothing was moved."), "list_write_conflicts shows it. Merge it into the page and cancel it, then move the page.".into()),
            "private_fact" => (
                "visibility_not_applied",
                "The page is open, and its new facts table has a private row, or can't be read. In Git everybody could read that. Nothing was saved.".into(),
                "Save a private fact with remember and visibility: private. Every row of an open page says world.".into(),
            ),
            "repository_shared" => ("unknown_source", format!("Nothing can be saved there: {about}."), "The brain's owner has to give this private source a repository of its own.".into()),
            "name_taken" => ("page_identity_changed", format!("Another file has this page's name: {about}. Nothing was saved."), "Choose another name, or rename one of the files in its folder.".into()),
            "mark_missing" => ("invalid_frontmatter", format!("The page is private, and its file no longer says so: {about}. Nothing was saved."), "Put `visibility: private` between its --- lines with put_page, or `visibility: world` to open it.".into()),
            "unreadable" => ("invalid_params", format!("The page couldn't be read back: {about}. Nothing was saved."), "Correct its text.".into()),
            _ => ("internal_error", format!("The brain's store said: {why}"), "Try again with the same request_id. It is saved once at most.".into()),
        };
        Self {
            code: code.into(),
            message,
            suggestion,
        }
    }
}

/// Lets `write` ask `check`, whose own refusal goes to the caller.
fn checked(
    check: &Check,
    write: impl FnOnce(&dyn Fn(&Access) -> store::Result<()>) -> store::Result<Known>,
) -> Result<Known> {
    let why = RefCell::new(None);
    let ask = |access: &Access| {
        check(access).map_err(|e| {
            why.replace(Some(e));
            Error::Refused("not_allowed".into())
        })
    };
    write(&ask).map_err(|e| why.take().unwrap_or_else(|| e.into()))
}

impl Host<'_> {
    pub fn store(&self) -> &Store {
        &self.brain.engine().store
    }
    /// The sources with a checkout. Nothing can be saved in another.
    pub fn sources(&self) -> Vec<String> {
        self.brain.sources()
    }
    /// Whether its repository can't be read now. Its pages are read as the store has them, and nothing can be saved there.
    pub fn is_gone(&self, source: &str) -> bool {
        self.brain.is_gone(source)
    }
    /// The file of the page with this name, or where a new one goes.
    pub fn path(&self, source: &str, slug: &str) -> Result<String> {
        Ok(self.brain.path(source, slug)?)
    }
    pub fn file(&self, source: &str, path: &str) -> Result<Newest> {
        Ok(self.brain.file(source, path)?)
    }
    /// What a deleted file last said.
    pub fn last(&self, source: &str, path: &str) -> Result<Option<Vec<u8>>> {
        Ok(self.brain.last(source, path)?)
    }
    /// Whether it isn't deleted, but in another source.
    pub fn went_elsewhere(&self, source: &str, path: &str) -> Result<bool> {
        Ok(self.brain.went_elsewhere(source, path)?)
    }
    pub fn text_in_git(&self, source: &str, path: &str) -> Result<Option<Vec<u8>>> {
        Ok(self.brain.text_in_git(source, path)?)
    }
    /// Whether Git gets nothing of this file, so that no other one there may name it.
    pub fn stays_here(&self, source: &str, path: &str) -> Result<bool> {
        Ok(self.brain.stays_here(source, path)?)
    }
    pub fn known(&self, number: &str) -> Result<Option<Known>> {
        Ok(self.brain.known(number)?)
    }
    /// How the source is doing. Nothing is known of one without a checkout.
    pub fn now(&self, source: &str) -> Now {
        self.brain.now(source).unwrap_or_default()
    }
    pub(crate) fn save(
        &self,
        source: &str,
        save: Save,
        loose: Option<Loose>,
        answer: Value,
        check: &Check,
    ) -> Result<Known> {
        checked(check, |ask| self.brain.save_and_end(source, save, loose, answer, ask))
    }
    pub(crate) fn restore(
        &self,
        source: &str,
        save: Save,
        answer: Value,
        check: &Check,
    ) -> Result<Known> {
        checked(check, |ask| self.brain.restore(source, save, answer, ask))
    }
    /// The page's file as `move_to` would write it.
    pub(crate) fn would_move(&self, m: &Move, save: Save) -> Result<Vec<u8>> {
        Ok(self.brain.would_move(m, save, &|_| Ok(()))?)
    }
    pub(crate) fn move_to(
        &self,
        m: &Move,
        save: Save,
        answer: Value,
        check: &Check,
    ) -> Result<Known> {
        checked(check, |ask| self.brain.move_page(m, save, answer, ask))
    }
    pub(crate) fn purge(
        &self,
        source: &str,
        save: Save,
        answer: Value,
        check: &Check,
    ) -> Result<Known> {
        checked(check, |ask| self.brain.purge(source, save, answer, ask))
    }
}
