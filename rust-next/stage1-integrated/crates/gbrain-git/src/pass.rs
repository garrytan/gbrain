//! One pass: everything that waits and can go to Git goes there.

use crate::files::Contents as Files;
use crate::repo::Commit;
use crate::{Base, Error, Repo, Result, Save};
use std::collections::{BTreeMap, BTreeSet, HashSet};
use std::time::Duration;

/// How often a pass starts over when somebody else is quicker.
const TRIES: usize = 50;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Held {
    pub id: String,
    pub path: String,
    pub why: String,
    /// It waits for a person to commit or finish something. Otherwise somebody has to settle it with a new save.
    pub for_now: bool,
}
/// A save that is in Git now. What it left in each file can be more than it brought, if somebody else had changed another part.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Done {
    pub id: String,
    pub files: Vec<(String, Option<Vec<u8>>)>,
}
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Pass {
    /// The branch before and after it.
    pub from: Option<String>,
    pub to: Option<String>,
    pub done: Vec<Done>,
    pub held: Vec<Held>,
}

type Versions = BTreeMap<String, Vec<Option<Vec<u8>>>>;
struct Plan<'a> {
    ready: Vec<(&'a Save, Files)>,
    held: Vec<Held>,
    /// Git's version of each file, and what each save makes of it. A pass that was cut short may have left any of them.
    known: Versions,
}

impl Repo {
    /// Brings `waiting` to Git, in order. `in_git` says which saves are there already, up to the commit `head`; if the branch is elsewhere by now,
    /// nothing is done and the caller has to follow first. `check` looks at a file that Git put together from two changes, and says no if its parts
    /// don't fit. A file that was taken away is kept for `keep`, for an editor that still has it open.
    pub fn pass(
        &self,
        waiting: &[Save],
        head: Option<&str>,
        in_git: impl Fn(&str) -> bool,
        check: impl Fn(&str, &[u8]) -> bool,
        keep: Duration,
    ) -> Result<Option<Pass>> {
        let settled: HashSet<&str> = waiting
            .iter()
            .flat_map(|s| &s.settles)
            .map(|s| &s[..])
            .collect();
        let open: Vec<&Save> = waiting
            .iter()
            .filter(|s| !in_git(&s.id) && !settled.contains(&s.id[..]))
            .collect();
        let _one = self.alone()?;
        let mut last = Error::Moved(String::new());
        for _ in 0..TRIES {
            match self.try_pass(&open, head, &check, keep) {
                Err(Error::Moved(what)) => {
                    last = Error::Moved(what);
                    if self.head()?.as_deref() != head {
                        return Ok(None);
                    }
                }
                other => return other,
            }
        }
        Err(last)
    }

    fn try_pass(
        &self,
        open: &[&Save],
        head: Option<&str>,
        check: &impl Fn(&str, &[u8]) -> bool,
        keep: Duration,
    ) -> Result<Option<Pass>> {
        self.files.look_aside(keep)?;
        if self.head()?.as_deref() != head {
            return Ok(None);
        }
        let pass = |held, to: Option<&str>, done| Pass {
            from: head.map(Into::into),
            to: to.map(Into::into),
            done,
            held,
        };
        if open.is_empty() {
            return Ok(Some(pass(Vec::new(), head, Vec::new())));
        }
        if let Some(why) = self.in_the_middle()? {
            let held = open.iter().map(|s| Held {
                id: s.id.clone(),
                path: s.files[0].path.clone(),
                why: why.into(),
                for_now: true,
            });
            return Ok(Some(pass(held.collect(), head, Vec::new())));
        }
        self.wait_for_others()?;
        let plan = self.plan(open, head, check)?;
        if plan.ready.is_empty() {
            return Ok(Some(pass(plan.held, head, Vec::new())));
        }
        let (new, index) = self.make(head, &commits(&plan.ready))?;
        let mut files = Files::new();
        for (_, out) in &plan.ready {
            files.extend(out.clone());
        }
        // The branch goes after the files. A file older than the branch would look like a person's edit that takes the save back.
        self.files.put(&files, &plan.known)?;
        let new = self.swap(&index, head, new, Some(&files))?;
        let done = plan.ready.into_iter().map(|(s, out)| Done {
            id: s.id.clone(),
            files: out.into_iter().collect(),
        });
        Ok(Some(pass(plan.held, Some(&new), done.collect())))
    }

    fn plan<'a>(
        &self,
        open: &[&'a Save],
        head: Option<&str>,
        check: &impl Fn(&str, &[u8]) -> bool,
    ) -> Result<Plan<'a>> {
        let mut objects = self.objects()?;
        let (mut known, mut go, mut held) = (Versions::new(), Vec::new(), Vec::new());
        for s in open {
            let mut out = Files::new();
            let mut stop = None;
            for f in &s.files {
                for path in [Some(&f.path), f.from.as_ref()].into_iter().flatten() {
                    if let Some(why) = self.files.blocked(path)? {
                        stop = Some((path, why, true));
                    } else if !known.contains_key(path) {
                        let now = head.map(|h| self.read_in(&mut objects, h, path));
                        match now.unwrap_or(Ok(None)) {
                            Err(e @ Error::NotAFile(_)) => stop = Some((path, e.to_string(), true)),
                            now => drop(known.insert(path.clone(), vec![now?])),
                        }
                    }
                }
                if stop.is_some() {
                    break;
                }
                let now = |p: &String| known[p].last().cloned().flatten();
                let base = match &f.base {
                    Base::Nothing => Some(None),
                    Base::Bytes(b) => Some(Some(b.0.clone())),
                    // Gone from the repository altogether: nobody can say what the save changed.
                    Base::Commit(c) => {
                        let at = f.from.as_ref().unwrap_or(&f.path);
                        self.read_in(&mut objects, c, at)?.map(Some)
                    }
                };
                let was = f.from.as_ref().unwrap_or(&f.path);
                let new = f.bytes.as_ref().map(|b| b.0.clone());
                let taken = f.from.is_some() && now(&f.path).is_some() && now(&f.path) != new;
                let result = match base {
                    Some(base) if !taken => {
                        self.on_top(now(was), base, new.clone(), |b| check(&f.path, b))?
                    }
                    // It may be there already, from a pass that was cut short or by another way.
                    _ if now(&f.path) == new => Some(new.clone()),
                    _ => None,
                };
                let Some(result) = result else {
                    stop = Some((&f.path, "changed in the same place meanwhile".into(), false));
                    break;
                };
                if let Some(from) = &f.from {
                    out.insert(from.clone(), None);
                }
                out.insert(f.path.clone(), result);
            }
            if let Some((path, why, for_now)) = stop {
                let (id, path) = (s.id.clone(), path.clone());
                held.push(Held {
                    id,
                    path,
                    why,
                    for_now,
                });
                continue;
            }
            for (path, bytes) in &out {
                known.entry(path.clone()).or_default().push(bytes.clone());
            }
            go.push((*s, out));
        }
        let mut busy: BTreeSet<String> = self
            .untouched(&mut objects, &mut known)?
            .into_iter()
            .collect();
        let mut ready = Vec::new();
        for (s, out) in go {
            if let Some(path) = out.keys().find(|p| busy.contains(*p)) {
                held.push(Held {
                    id: s.id.clone(),
                    path: path.clone(),
                    why: "has an edit that isn't committed".into(),
                    for_now: true,
                });
                // What comes after it was made with it in mind.
                busy.extend(out.into_keys());
            } else {
                ready.push((s, out));
            }
        }
        Ok(Plan { ready, held, known })
    }

    /// What the file is with the save on top of Git's version. `None` if both changed the same lines.
    fn on_top(
        &self,
        now: Option<Vec<u8>>,
        base: Option<Vec<u8>>,
        new: Option<Vec<u8>>,
        check: impl Fn(&[u8]) -> bool,
    ) -> Result<Option<Option<Vec<u8>>>> {
        if now == base || now == new {
            return Ok(Some(new));
        }
        let (Some(now), Some(base), Some(new)) = (now, base, new) else {
            return Ok(None);
        };
        let both = self.merge(&now, &base, &new)?;
        Ok(both.filter(|b| check(b)).map(Some))
    }
}

/// Everything goes into one commit, unless a file has two versions: then the second is in the next one, so every version is in Git.
fn commits<'a>(ready: &[(&'a Save, Files)]) -> Vec<Commit<'a>> {
    let mut all: Vec<Commit> = Vec::new();
    for (s, out) in ready {
        let has_one = |c: &Commit| out.keys().any(|p| c.files.contains_key(p));
        let at = all.iter().rposition(has_one).map_or(0, |i| i + 1);
        if at == all.len() {
            all.push(Commit::default());
        }
        all[at].saves.push(s);
        all[at].files.extend(out.clone());
    }
    all
}
