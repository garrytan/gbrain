//! One pass: everything that waits and can go to Git goes there.

use crate::files::{Contents as Files, read, write_new};
use crate::repo::Commit;
use crate::run::output;
use crate::{Base, Bytes, Error, File, Repo, Result, Save};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::fs;
use std::path::PathBuf;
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
        let left = read(&self.doing())?.unwrap_or_default();
        let cut_short = self.cut_short(&left)?;
        if open.is_empty() && cut_short.is_empty() {
            return Ok(Some(pass(Vec::new(), head, Vec::new())));
        }
        if let Some(why) = self.in_the_middle()? {
            let held = open.iter().map(|s| Held {
                id: s.id.clone(),
                path: s.files.first().map_or(String::new(), |f| f.path.clone()),
                why: why.into(),
                for_now: true,
            });
            return Ok(Some(pass(held.collect(), head, Vec::new())));
        }
        self.wait_for_others()?;
        let plan = self.plan(open, head, check, &cut_short)?;
        // Saves can be gone since, with the page they were for.
        let ours = |p: &String| plan.ready.iter().any(|(_, out)| out.contains_key(p));
        self.take_back(head, cut_short.iter().filter(|(p, _)| !ours(p)))?;
        if plan.ready.is_empty() {
            if !cut_short.is_empty() {
                self.note_doing(b"")?;
            }
            return Ok(Some(pass(plan.held, head, Vec::new())));
        }
        let (new, index) = self.make(head, &commits(&plan.ready))?;
        let mut files = Files::new();
        for (_, out) in &plan.ready {
            files.extend(out.clone());
        }
        // The branch goes after the files. A file older than the branch would look like a person's edit that takes the save back.
        // What an earlier one left stays in it, until a pass gets to the end.
        self.note_doing(&[&left[..], &index].concat())?;
        self.files.put(&files, &plan.known)?;
        let new = self.swap(&index, head, new, Some(&files))?;
        self.note_doing(b"")?;
        let done = plan.ready.into_iter().map(|(s, out)| Done {
            id: s.id.clone(),
            files: out.into_iter().collect(),
        });
        Ok(Some(pass(plan.held, Some(&new), done.collect())))
    }

    fn doing(&self) -> PathBuf {
        self.files.own.join("doing")
    }
    fn note_doing(&self, what: &[u8]) -> Result<()> {
        let new = self.doing().with_extension("new");
        write_new(&new, what)?;
        Ok(fs::rename(new, self.doing())?)
    }
    /// What a pass was about to put into the checkout and didn't get to the end, and those that tried again after it.
    fn cut_short(&self, doing: &[u8]) -> Result<Versions> {
        let mut all = Versions::new();
        if doing.is_empty() {
            return Ok(all);
        }
        let mut objects = self.objects()?;
        for entry in doing.split(|b| *b == 0) {
            let entry = String::from_utf8_lossy(entry);
            let Some((what, path)) = entry.split_once('\t') else {
                continue;
            };
            let id = what.split_once(' ').map_or("", |(_, id)| id);
            let bytes = objects.get(id)?.map(|o| o.1);
            // One that isn't there any more is from long ago.
            let is_known = bytes.is_some() || id.bytes().all(|b| b == b'0');
            if let Some(path) = path.strip_prefix(&self.prefix).filter(|_| is_known) {
                all.entry(path.into()).or_default().push(bytes);
            }
        }
        Ok(all)
    }
    /// These were put into the checkout, or staged, and never got into a commit. Nobody else has touched them, so they're as Git has them again.
    fn take_back<'a>(
        &self,
        head: Option<&str>,
        all: impl Iterator<Item = (&'a String, &'a Vec<Option<Vec<u8>>>)>,
    ) -> Result<()> {
        let (mut objects, mut now, mut known) = (self.objects()?, Files::new(), Versions::new());
        for (path, ours) in all {
            let there = head.map(|h| self.read_in(&mut objects, h, path));
            let there = there.transpose()?.flatten();
            if *ours != [there.clone()] {
                known.insert(
                    path.clone(),
                    [std::slice::from_ref(&there), &ours[..]].concat(),
                );
                now.insert(path.clone(), there);
            }
        }
        for busy in self.untouched(&mut objects, &mut known)? {
            now.remove(&busy);
        }
        if now.is_empty() {
            return Ok(());
        }
        self.files.put(&now, &known)?;
        let mut c = self.git();
        let full = now.keys().map(|p| format!("{}{p}", self.prefix));
        output(c.args(["reset", "-q", "--"]).args(full), b"").map(|_| ())
    }

    fn plan<'a>(
        &self,
        open: &[&'a Save],
        head: Option<&str>,
        check: &impl Fn(&str, &[u8]) -> bool,
        cut_short: &Versions,
    ) -> Result<Plan<'a>> {
        let mut objects = self.objects()?;
        let (mut known, mut go, mut held) = (Versions::new(), Vec::new(), Vec::new());
        for (n, s) in open.iter().enumerate() {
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
                        match self.read_in(&mut objects, c, at) {
                            // A power cut can damage a commit. Then it's gone too.
                            Err(_) if !self.has(c)? => {
                                objects = self.objects()?;
                                None
                            }
                            was => was?.map(Some),
                        }
                    }
                };
                let was = f.from.as_ref().unwrap_or(&f.path);
                let new = f.bytes.as_ref().map(|b| b.0.clone());
                let taken = f.from.is_some() && now(&f.path).is_some() && now(&f.path) != new;
                let was_put = f.from.is_none() && cut_short.contains_key(&f.path);
                let result = match base {
                    Some(base)
                        if !taken
                            && now(was).is_some_and(|now| {
                                is_in(&now, base.as_deref(), f, &open[n + 1..], !was_put)
                            }) =>
                    {
                        Some(now(was))
                    }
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
        for (path, left) in cut_short {
            if let Some(known) = known.get_mut(path) {
                known.extend(left.clone());
            }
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

/// Whether somebody has committed what this save made of the file, with more of his own: he read it here, or a pass that put it into the checkout was cut
/// short. A line that's only gone says nothing: he can have changed it. `later`: a save made from this one can have replaced its lines. `whole`: every
/// line has to be there, in the same order.
fn is_in(now: &[u8], base: Option<&[u8]>, f: &File, later: &[&Save], whole: bool) -> bool {
    let Some(Bytes(new)) = &f.bytes else {
        return false;
    };
    let count = |b: &[u8]| {
        let mut all = HashMap::<Vec<u8>, isize>::new();
        for line in b.split(|c| *c == b'\n') {
            *all.entry(line.into()).or_default() += 1;
        }
        all
    };
    let (now_has, had, has) = (count(now), count(base.unwrap_or_default()), count(new));
    let n = |all: &HashMap<Vec<u8>, isize>, line| all.get(line).copied().unwrap_or(0);
    let mut has_new = false;
    let all = had.keys().chain(has.keys()).all(|line| {
        let (his, ours) = (
            n(&now_has, line) - n(&had, line),
            n(&has, line) - n(&had, line),
        );
        has_new |= ours > 0 && !line.trim_ascii().is_empty();
        ours == 0 || ours > 0 && his >= ours || ours < 0 && his <= ours
    });
    let made_from_it =
        |g: &&File| g.path == f.path && matches!(&g.base, Base::Bytes(b) if b.0 == *new);
    let mut his = now.split(|c| *c == b'\n');
    let mut in_order = || new.split(|c| *c == b'\n').all(|l| his.any(|h| h == l));
    all && has_new && (!whole || in_order())
        || later.iter().enumerate().any(|(i, s)| {
            let mut next = s.files.iter().filter(made_from_it);
            next.any(|g| is_in(now, Some(new), g, &later[i + 1..], whole))
        })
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
