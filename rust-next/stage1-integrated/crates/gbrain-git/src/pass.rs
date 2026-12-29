//! One pass: everything that waits and can go to Git goes there.

use crate::files::{Contents as Files, read, write_new};
use crate::repo::Commit;
use crate::run::output;
use crate::{Base, Error, File, Repo, Result, Save};
use std::collections::{BTreeMap, HashMap, HashSet};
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
                Err(Error::Git(why)) if head.is_some_and(|h| !self.has(h).unwrap_or(true)) => {
                    let head = head.unwrap_or_default();
                    return Err(Error::Git(format!("{head} can't be read: {why}")));
                }
                other => return other,
            }
        }
        Err(last)
    }

    /// Why this save wouldn't get into a commit now, or `None` if it would. Nothing is changed.
    pub fn would_wait(&self, save: &Save, head: Option<&str>) -> Result<Option<String>> {
        let _one = self.alone()?;
        let free = self.wait_for_others();
        if let Some(why) = self.in_the_middle()? {
            return Ok(Some(why.into()));
        }
        free?;
        if self.head()?.as_deref() != head {
            return Ok(Some("somebody has just made a commit".into()));
        }
        let plan = self.plan(&[save], head, &|_, _| true, &Versions::new())?;
        let held = plan.held.into_iter().next();
        Ok(held.map(|h| format!("{}: {}", h.path, h.why)))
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
        // A push that was cut short can have left something in the whole checkout.
        let whole = self.whole();
        let (left, all_cut_short) = whole.cut_short()?;
        let in_ours = |p: &String| p.strip_prefix(&self.files.prefix).map(String::from);
        let cut_short: Versions = (all_cut_short.iter())
            .filter_map(|(p, v)| Some((in_ours(p)?, v.clone())))
            .collect();
        if open.is_empty() && all_cut_short.is_empty() {
            return Ok(Some(pass(Vec::new(), head, Vec::new())));
        }
        // A commit that is on its way is waited for. One whose message somebody is writing takes longer.
        let free = self.wait_for_others();
        if let Some(why) = self.in_the_middle()? {
            let held = open.iter().map(|s| Held {
                id: s.id.clone(),
                path: s.files.first().map_or(String::new(), |f| f.path.clone()),
                why: why.into(),
                for_now: true,
            });
            return Ok(Some(pass(held.collect(), head, Vec::new())));
        }
        free?;
        if self.head()?.as_deref() != head {
            return Ok(None);
        }
        let plan = self.plan(open, head, check, &cut_short)?;
        // Saves can be gone since, with the page they were for.
        let ours = |p: &String| {
            let p = in_ours(p);
            p.is_some_and(|p| plan.ready.iter().any(|(_, out)| out.contains_key(&p)))
        };
        whole.take_back(head, all_cut_short.iter().filter(|(p, _)| !ours(p)))?;
        if plan.ready.is_empty() {
            if !all_cut_short.is_empty() {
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
    pub(crate) fn note_doing(&self, what: &[u8]) -> Result<()> {
        let new = self.doing().with_extension("new");
        write_new(&new, what)?;
        Ok(fs::rename(new, self.doing())?)
    }
    /// What was about to be put into the checkout and didn't get to the end, as it was noted and by file. Also what tried again after it.
    pub(crate) fn cut_short(&self) -> Result<(Vec<u8>, Versions)> {
        let (doing, mut all) = (read(&self.doing())?.unwrap_or_default(), Versions::new());
        if doing.is_empty() {
            return Ok((doing, all));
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
            if let Some(path) = path.strip_prefix(&self.files.prefix).filter(|_| is_known) {
                all.entry(path.into()).or_default().push(bytes);
            }
        }
        Ok((doing, all))
    }
    /// These were put into the checkout, or staged, and never got into a commit. Nobody else has touched them, so they're as Git has them again.
    pub(crate) fn take_back<'a>(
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
        let full = now.keys().map(|p| format!("{}{p}", self.files.prefix));
        let Some(head) = head else {
            let mut c = self.git();
            c.args([
                "reset",
                "-q",
                "--pathspec-from-file=-",
                "--pathspec-file-nul",
            ]);
            let full: String = full.map(|p| p + "\0").collect();
            return output(&mut c, full.as_bytes()).map(|_| ());
        };
        // Not with `git reset`: killed in it, Git would leave a lock that nobody can tell from a person's.
        let mut index = self.entries(head, full)?;
        for path in now.iter().filter(|(_, b)| b.is_none()).map(|(p, _)| p) {
            let none = "0".repeat(head.len());
            index.extend(format!("0 {none}\t{}{path}\0", self.files.prefix).bytes());
        }
        self.swap(&index, Some(head), head.into(), None).map(|_| ())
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
                let result = match base {
                    Some(base) if !taken => {
                        self.on_top(now(was), base, f, &open[n + 1..], |b| check(&f.path, b))?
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
        let comes = go
            .iter()
            .flat_map(|(_, out)| out)
            .filter(|(_, b)| b.is_some());
        let comes = comes
            .map(|(p, _)| (p.clone(), known[p][0].is_none()))
            .collect();
        let mut busy = self.kept_out(&comes)?;
        for path in self.untouched(&mut objects, &mut known)? {
            busy.insert(path, "has an edit that isn't committed".into());
        }
        let mut ready = Vec::new();
        for (s, out) in go {
            let stop = out.keys().find_map(|p| Some((p, busy.get(p)?.clone())));
            if let Some((path, why)) = stop {
                held.push(Held {
                    id: s.id.clone(),
                    path: path.clone(),
                    why: why.clone(),
                    for_now: true,
                });
                // What comes after it was made with it in mind.
                for path in out.into_keys() {
                    busy.entry(path).or_insert_with(|| why.clone());
                }
            } else {
                ready.push((s, out));
            }
        }
        Ok(Plan { ready, held, known })
    }

    /// What the file is with the save on top of Git's version. `None` if both changed the same lines, or if somebody has put the save's lines there at
    /// another place. `later`: the saves after it.
    fn on_top(
        &self,
        now: Option<Vec<u8>>,
        base: Option<Vec<u8>>,
        f: &File,
        later: &[&Save],
        check: impl Fn(&[u8]) -> bool,
    ) -> Result<Option<Option<Vec<u8>>>> {
        let new = f.bytes.as_ref().map(|b| b.0.clone());
        if now == base || now == new {
            return Ok(Some(new));
        }
        let (Some(now), Some(base), Some(new)) = (now, base, new) else {
            return Ok(None);
        };
        let is_there = match self.merge(&now, &base, &new)? {
            Some(both) if both == now => true,
            Some(both) if !has_lines(&now, &base, &new) => {
                return Ok(check(&both).then_some(Some(both)));
            }
            Some(_) => false,
            None => self.is_in_a_later_one(&now, &base, f, later)?,
        };
        Ok(is_there.then_some(Some(now)))
    }
    /// Whether Git has a later save that was made from this one and replaced some of its lines.
    fn is_in_a_later_one(
        &self,
        now: &[u8],
        base: &[u8],
        f: &File,
        later: &[&Save],
    ) -> Result<bool> {
        /// More have come since only if the brain wasn't running for long.
        const MOST: usize = 10;
        let mut versions = vec![f.bytes.as_ref()];
        let mut made_from_it = Vec::new();
        for g in later.iter().flat_map(|s| &s.files) {
            if let (Base::Bytes(was), Some(next)) = (&g.base, &g.bytes)
                && g.path == f.path
                && versions.contains(&Some(was))
            {
                versions.push(Some(next));
                made_from_it.push((was, next));
            }
        }
        for (was, next) in made_from_it.into_iter().rev().take(MOST) {
            let has = |from: &[u8]| -> Result<bool> {
                Ok(now == next.0 || self.merge(now, from, &next.0)?.is_some_and(|b| b == now))
            };
            if has(&was.0)? {
                return has(base);
            }
        }
        Ok(false)
    }
}

/// Whether `now` has the lines that `new` adds to `base`, in their order.
fn has_lines(now: &[u8], base: &[u8], new: &[u8]) -> bool {
    let count = |b: &[u8]| {
        let mut all = HashMap::<Vec<u8>, isize>::new();
        for line in b.split(|c| *c == b'\n') {
            *all.entry(line.into()).or_default() += 1;
        }
        all
    };
    let (now_has, had, has) = (count(now), count(base), count(new));
    let mut adds = false;
    let all = has.keys().all(|line| {
        let n = |all: &HashMap<Vec<u8>, isize>| all.get(line).copied().unwrap_or(0);
        let more = n(&has) - n(&had);
        adds |= more > 0 && !line.trim_ascii().is_empty();
        more <= 0 || n(&now_has) - n(&had) >= more
    });
    let mut his = now.split(|c| *c == b'\n');
    all && adds && new.split(|c| *c == b'\n').all(|l| his.any(|h| h == l))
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
