//! What became of a save, and the ones that wait for somebody to merge them.

use crate::commands::{Ask, Plan, half_of};
use crate::{Result, refuse};
use gbrain_pages::Files;
use gbrain_records::files::Pages;
use gbrain_sources::{Known, State};
use serde_json::{Value, json};

fn unknown<T>(request: &str) -> Result<T> {
    refuse(
        "not_found",
        format!("No save with the request_id {request} was confirmed, or you can't see it."),
        "A save that isn't known was never made: call the command again with the same request_id.",
    )
}

impl Ask<'_> {
    /// His own by the id he gave it, or one that waits to be merged by the number it's listed with. He may lose his access after a save, and its page may
    /// become somebody's private one.
    fn asked_for(&self, request: &str) -> Result<Option<Known>> {
        let is_held = |k: &Known| matches!(k.state, State::Held(_));
        let own = self.host.known(&self.number(request))?;
        let known = if own.is_some() {
            own
        } else {
            self.host.known(request)?.filter(is_held)
        };
        match known {
            Some(k) if self.reads(&k.source) && (!is_held(&k) || self.held(&k)?.is_some()) => {
                Ok(Some(k))
            }
            _ => Ok(None),
        }
    }
    /// The texts of its pages, if he may read all of them.
    fn held(&self, known: &Known) -> Result<Option<Vec<Value>>> {
        let pages = known
            .save
            .iter()
            .flat_map(|s| &s.files)
            .filter(|f| Files.slug(&f.path).is_some());
        pages.map(|f| self.held_text(&known.source, f)).collect()
    }
    fn conflict(&self, known: &Known) -> Result<Option<Value>> {
        let (State::Held(_), Some(save)) = (&known.state, &known.save) else {
            return Ok(None);
        };
        let Some(mut pages) = self.held(known)? else { return Ok(None) };
        // What it changed in a folder that stays here isn't there either.
        let half = self.host.known(&half_of(&known.id))?.and_then(|h| h.save);
        for f in half.iter().flat_map(|s| &s.files).filter(|f| Files.slug(&f.path).is_some()) {
            pages.extend(self.held_text(&known.source, f)?);
        }
        Ok(Some(json!({ "request_id": known.id, "source_id": known.source, "saved_by": save.who.name, "saved_at": save.at, "reason": save.why, "conflict": known.state.code(), "pages": pages })))
    }

    pub fn get_write_request(&self) -> Result<Value> {
        let request = self.need("request_id", self.p.request_id.as_ref())?;
        let Some(known) = self.asked_for(request)? else {
            return unknown(request);
        };
        let mut out = self.receipt(&known, request)?;
        if let Some(conflict) = self.conflict(&known)? {
            out["write_conflict"] = conflict;
        }
        Ok(out)
    }

    pub fn list_write_conflicts(&self) -> Result<Value> {
        let sources = self
            .p
            .source_id
            .clone()
            .map_or_else(|| self.host.sources(), |s| vec![s]);
        let mut all = Vec::new();
        for source in sources.iter().filter(|s| self.reads(s)) {
            for known in self.host.brain.held(source) {
                all.extend(self.conflict(&known)?);
            }
        }
        Ok(json!({ "conflicts": all }))
    }

    /// Only one that waits to be merged can be given up: Git's version stays. Any other is in the brain already, and is undone by a new save.
    pub fn cancel_write_request(&self) -> Result<Value> {
        let request = self.need("request_id", self.p.request_id.as_ref())?;
        let Some(known) = self.asked_for(request)? else {
            return unknown(request);
        };
        if !matches!(known.state, State::Held(_)) {
            return refuse(
                "invalid_params",
                "This save is in the brain already. Nothing was changed.",
                "Change the page again with edit_page, or bring it back with restore_page.",
            );
        }
        // Its text is nowhere else, unless somebody has merged it.
        let answer = json!({ "status": "cancelled", "cancelled": known.id });
        self.to_cancel(&known.id).save(|| {
            let access = self.access();
            // Git names the owner for a connection that names nobody, which can only show that it made the save by its own number.
            let is_his = known.id == self.number(request)
                || !self.is_unnamed()
                    && known
                        .save
                        .as_ref()
                        .is_some_and(|s| s.who.name == self.person(&access).name);
            if !is_his && !self.owns(&access, &known.source) {
                return refuse(
                    "permission_denied",
                    "Somebody else made this save, and its text would be lost. Nothing was changed.",
                    "Merge it into the page. Then whoever made it, or the source's owner, cancels it.",
                );
            }
            Ok(Plan {
                source: known.source.clone(),
                files: Vec::new(),
                is_private: false,
                loose: None,
                answer: answer.clone(),
            })
        })
    }
}
