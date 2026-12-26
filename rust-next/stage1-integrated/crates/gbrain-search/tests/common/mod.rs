#![allow(dead_code)]

use gbrain_search::{Of, Origin, Pages};
use gbrain_search::files::{Step, Watch};
use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, LazyLock, Mutex};

pub struct Temp(pub PathBuf);

impl Temp {
    pub fn new() -> Self {
        static NEXT: AtomicU64 = AtomicU64::new(0);
        // In memory where there is such a place: no test here depends on a real sync, and they make many thousands.
        let shared = PathBuf::from("/dev/shm");
        let path = if shared.is_dir() { shared } else { std::env::temp_dir() }.join(format!("gbrain-search-{}-{}", std::process::id(), NEXT.fetch_add(1, Ordering::Relaxed)));
        let _ = std::fs::remove_dir_all(&path);
        std::fs::create_dir_all(&path).unwrap();
        Self(path)
    }
}

impl Drop for Temp {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// A brain whose store was never made again.
pub fn of(brain: u128) -> Of {
    Of { brain, made: brain }
}
/// The first brain's store, made again.
pub fn again(made: u128) -> Of {
    Of { brain: 1, made }
}

/// Every page that these tests use.
pub fn every() -> &'static Pages {
    static EVERY: LazyLock<Pages> = LazyLock::new(|| (0..2_000).collect());
    &EVERY
}

/// Vectors for a test that doesn't care what they were made from.
pub fn plain<'a>(items: &[(u32, &'a [f32])]) -> Vec<(u32, Origin, &'a [f32])> {
    items.iter().map(|(n, v)| (*n, Origin([0; 8]), *v)).collect()
}

pub struct Random(pub u64);

impl Random {
    pub fn next(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut z = self.0;
        z = (z ^ z >> 30).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ z >> 27).wrapping_mul(0x94D0_49BB_1331_11EB);
        z ^ z >> 31
    }

    pub fn below(&mut self, n: usize) -> usize {
        (self.next() % n as u64) as usize
    }

    pub fn vector(&mut self, dims: usize) -> Vec<f32> {
        (0..dims).map(|_| (0..4).map(|_| self.below(2001) as f32 / 1000.0 - 1.0).sum()).collect()
    }
}

#[derive(Clone, Debug)]
pub enum Done {
    Create,
    Write { at: usize, data: Vec<u8> },
    Sync,
    Rename { to: PathBuf },
    Remove,
    SyncDir,
}

/// Remembers every step, to replay the disk as a power cut could have left it.
#[derive(Default)]
pub struct Recorder {
    pub steps: Mutex<Vec<(PathBuf, Done)>>,
}

impl Recorder {
    pub fn watch(self: &Arc<Self>) -> Watch {
        let me = self.clone();
        Arc::new(move |path, step| {
            let done = match step {
                Step::Create => Done::Create,
                Step::Write { at, data } => Done::Write { at: *at as usize, data: data.to_vec() },
                Step::Sync => Done::Sync,
                Step::Rename { to } => Done::Rename { to: to.to_path_buf() },
                Step::Remove => Done::Remove,
                Step::SyncDir => Done::SyncDir,
            };
            me.steps.lock().unwrap().push((path.to_path_buf(), done));
            Ok(())
        })
    }

    pub fn count(&self) -> usize {
        self.steps.lock().unwrap().len()
    }

    /// Rebuilds the directory after the first `count` steps and a power cut. Of what wasn't synced, any 512-byte sector may be there or
    /// not, and each directory has a random part of its latest changes.
    pub fn cut(&self, from: &Path, count: usize, seed: u64, to: &Path) {
        #[derive(Default)]
        struct Body {
            synced: Vec<u8>,
            loose: Vec<(usize, Vec<u8>)>,
        }
        fn write(body: &mut Vec<u8>, at: usize, data: &[u8]) {
            body.resize(body.len().max(at + data.len()), 0);
            body[at..at + data.len()].copy_from_slice(data);
        }
        #[derive(Clone)]
        enum Name {
            Is(PathBuf, usize),
            Gone(PathBuf),
        }
        let mut random = Random(seed);
        let (mut bodies, mut now) = (Vec::<Body>::new(), HashMap::<PathBuf, usize>::new());
        let (mut synced, mut loose) = (BTreeMap::<PathBuf, usize>::new(), HashMap::<PathBuf, Vec<Name>>::new());
        fn apply(names: &mut BTreeMap<PathBuf, usize>, changes: impl IntoIterator<Item = Name>) {
            for n in changes {
                match n {
                    Name::Is(p, body) => drop(names.insert(p, body)),
                    Name::Gone(p) => drop(names.remove(&p)),
                }
            }
        }
        for (path, done) in &self.steps.lock().unwrap()[..count] {
            let parent = path.parent().unwrap().to_path_buf();
            match done {
                Done::Create => {
                    now.insert(path.clone(), bodies.len());
                    loose.entry(parent).or_default().push(Name::Is(path.clone(), bodies.len()));
                    bodies.push(Body::default());
                }
                Done::Write { at, data } => bodies[now[path]].loose.push((*at, data.clone())),
                Done::Sync => {
                    let Body { synced, loose } = &mut bodies[now[path]];
                    loose.drain(..).for_each(|(at, data)| write(synced, at, &data));
                }
                Done::Rename { to } => {
                    let body = now.remove(path).unwrap();
                    now.insert(to.clone(), body);
                    loose.entry(parent).or_default().extend([Name::Is(to.clone(), body), Name::Gone(path.clone())]);
                }
                Done::Remove => {
                    if now.remove(path).is_some() {
                        loose.entry(parent).or_default().push(Name::Gone(path.clone()));
                    }
                }
                Done::SyncDir => {
                    let dir = path.components().collect::<PathBuf>();
                    apply(&mut synced, loose.remove(&dir).unwrap_or_default());
                }
            }
        }
        for changes in loose.into_values() {
            let some = random.below(changes.len() + 1);
            apply(&mut synced, changes.into_iter().take(some));
        }
        // A rename that got halfway leaves one file under both names.
        let mut written = HashMap::<usize, PathBuf>::new();
        for (path, body) in synced {
            let target = to.join(path.strip_prefix(from).unwrap());
            std::fs::create_dir_all(target.parent().unwrap()).unwrap();
            if let Some(same) = written.get(&body) {
                std::fs::hard_link(same, target).unwrap();
                continue;
            }
            let Body { synced: mut bytes, loose } = std::mem::take(&mut bodies[body]);
            for (at, data) in &loose {
                let mut from = *at;
                while from < at + data.len() {
                    let to = (from / 512 * 512 + 512).min(at + data.len());
                    if random.below(2) == 0 {
                        write(&mut bytes, from, &data[from - at..to - at]);
                    }
                    from = to;
                }
            }
            std::fs::write(&target, bytes).unwrap();
            written.insert(body, target);
        }
    }
}

/// Every byte in every file below `dir`.
pub fn all_bytes(dir: &Path) -> Vec<Vec<u8>> {
    let mut out = Vec::new();
    for e in std::fs::read_dir(dir).unwrap() {
        let path = e.unwrap().path();
        if path.is_dir() { out.extend(all_bytes(&path)) } else { out.push(std::fs::read(path).unwrap()) }
    }
    out
}

/// The first of `traces` that any of the files holds.
pub fn find(files: &[Vec<u8>], traces: &[Vec<u8>]) -> Option<usize> {
    let start = |b: &[u8]| usize::from(b[0]) << 8 | usize::from(b[1]);
    let mut by_start = vec![Vec::new(); 1 << 16];
    traces.iter().enumerate().for_each(|(i, t)| by_start[start(t)].push(i));
    files.iter().flat_map(|f| (0..f.len().saturating_sub(1)).map(move |at| &f[at..])).find_map(|rest| by_start[start(rest)].iter().find(|i| rest.starts_with(&traces[**i])).copied())
}

pub fn holds(files: &[Vec<u8>], what: &[u8]) -> bool {
    find(files, &[what.to_vec()]).is_some()
}
