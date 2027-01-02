//! A folder of backups, by itself: every backup in it gives back what was put in, whatever happened to the others.

use gbrain_records::backups::{Backups, Cut, Folder, Of, Room, Run, is_no_room, rows};
use gbrain_records::disk::Io;
use gbrain_records::store::Result;
use serde_json::json;
use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;

struct Dir(PathBuf);
impl Drop for Dir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}
fn dir(name: &str) -> Dir {
    let d = Dir(std::env::temp_dir().join(format!("gbrain-folder-{name}-{}", std::process::id())));
    let _ = std::fs::remove_dir_all(&d.0);
    d
}
/// The same numbers each time.
struct Dice(u64);
impl Dice {
    fn below(&mut self, n: u64) -> u64 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        self.0 % n
    }
}
type Table = BTreeMap<Vec<u8>, Vec<u8>>;

fn of(brain: u128, line: &str) -> Of {
    Of { brain, line: line.into() }
}
fn open(at: &Path, of: &Of, room: Room) -> Result<Folder> {
    Folder::open(at, of, room, Arc::new(Io::default()))
}
fn fill(run: &mut Run, table: &Table) -> Result<()> {
    let part = run.part("rows");
    let mut cut = Cut::new(part, 4096);
    for (k, v) in table {
        cut.row(run, k, v)?;
    }
    cut.end(run)
}
fn read(at: &Path, name: &str) -> Result<Table> {
    let all = Backups::read(at)?;
    let kept = all.all.iter().find(|k| k.name == name).unwrap();
    let mut table = Table::new();
    all.open(kept).each("rows", |piece| {
        rows(piece, |k, v| {
            table.insert(k.into(), v.into());
            Ok(())
        })
    })?;
    Ok(table)
}
fn table(dice: &mut Dice, rows: u64) -> Table {
    (0..rows).map(|n| (n.to_be_bytes().to_vec(), (0..dice.below(300)).map(|_| dice.below(256) as u8).collect())).collect()
}
fn pieces(at: &Path) -> BTreeSet<String> {
    std::fs::read_dir(at).unwrap().map(|f| f.unwrap().file_name().into_string().unwrap()).filter(|n| n.ends_with(".pieces")).collect()
}
const DAY: u64 = 86_400;

#[test]
fn each_backup_stays_whole_while_others_come_and_go() {
    let d = dir("random");
    let mut dice = Dice(0x9e37_79b9_7f4a_7c15);
    let mut now = table(&mut dice, 2000);
    let (mine, other) = (of(7, ""), of(7, "restored"));
    let mut model: BTreeMap<String, (bool, Table)> = BTreeMap::new();
    for round in 0..120 {
        for _ in 0..dice.below(40) {
            let key = dice.below(2500).to_be_bytes().to_vec();
            if dice.below(3) == 0 {
                now.remove(&key);
            } else {
                now.insert(key, (0..dice.below(600)).map(|_| dice.below(256) as u8).collect());
            }
        }
        // Once in a while everything is another.
        if dice.below(40) == 0 {
            now = table(&mut dice, 2000);
        }
        let is_other = dice.below(6) == 0;
        let mut folder = open(&d.0, if is_other { &other } else { &mine }, Room::Bytes(0)).unwrap();
        // Also with the clock set back.
        let mut run = folder.begin(DAY * (1000 + round) - dice.below(3 * DAY)).unwrap();
        fill(&mut run, &now).unwrap();
        if dice.below(5) == 0 {
            // Cut short.
            drop(run);
            let kept: Vec<_> = folder.backups().all.iter().map(|k| k.name.clone()).collect();
            assert_eq!(kept, model.keys().cloned().collect::<Vec<_>>());
        } else {
            let made = run.done(json!({ "round": round })).unwrap();
            folder.took(&made).unwrap();
            assert!(model.keys().all(|k| *k < made.name), "{} is the newest", made.name);
            model.insert(made.name, (is_other, now.clone()));
        }
        for gone in folder.keep(1 + dice.below(7) as usize, &BTreeSet::new()).unwrap() {
            let (whose, _) = model.remove(&gone).unwrap();
            assert_eq!(whose, is_other, "only its own");
        }
        drop(folder);
        for (name, (_, was)) in &model {
            assert!(read(&d.0, name).unwrap() == *was, "{round}: {name}");
        }
    }
    let list = Backups::read(&d.0).unwrap();
    assert!(list.damaged.is_empty() && list.all.len() == model.len());
    assert!(pieces(&d.0).len() <= 16, "files that nobody needs are gone: {:?}", pieces(&d.0));
}

#[test]
fn a_day_with_few_changes_adds_little() {
    let d = dir("little");
    let mut dice = Dice(5);
    let mut now = table(&mut dice, 20_000);
    let mut made = Vec::new();
    for day in 0..3 {
        let folder = open(&d.0, &of(7, ""), Room::Bytes(0)).unwrap();
        let mut run = folder.begin(DAY * (100 + day)).unwrap();
        fill(&mut run, &now).unwrap();
        made.push(run.done(json!({})).unwrap());
        for _ in 0..10 {
            now.insert(dice.below(20_000).to_be_bytes().to_vec(), b"changed".to_vec());
        }
        // One less at the front moves nothing else.
        now.pop_first();
    }
    assert_eq!(made[0].new_bytes, made[0].bytes);
    assert!(made[1..].iter().all(|m| m.new_bytes > 0 && m.new_bytes * 20 < m.bytes), "{made:?}");
}

#[test]
fn a_damaged_piece_is_found_and_written_once_more() {
    let d = dir("damaged");
    let was = table(&mut Dice(3), 3000);
    let write = |day: u64| {
        let folder = open(&d.0, &of(7, ""), Room::Bytes(0)).unwrap();
        let mut run = folder.begin(DAY * day).unwrap();
        fill(&mut run, &was).unwrap();
        run.done(json!({})).unwrap()
    };
    let first = write(100);
    let file = d.0.join(format!("{}.pieces", first.name));
    let mut bytes = std::fs::read(&file).unwrap();
    let middle = bytes.len() / 2;
    bytes[middle] ^= 1;
    std::fs::write(&file, bytes).unwrap();
    let why = read(&d.0, &first.name).unwrap_err().to_string();
    assert!(why.contains("backup_damaged"), "{why}");
    let new: Vec<_> = (101..131).map(write).filter(|m| m.new_bytes > 0).collect();
    assert_eq!(new.len(), 1, "within a month: {new:?}");
    // Now it's whole in both, for the one has it from the other.
    assert!(read(&d.0, &new[0].name).unwrap() == was && read(&d.0, &first.name).unwrap() == was);

    // A list that is cut isn't used, and the rest is.
    let list = d.0.join(format!("{}.backup", new[0].name));
    let bytes = std::fs::read(&list).unwrap();
    std::fs::write(&list, &bytes[..bytes.len() - 7]).unwrap();
    let all = Backups::read(&d.0).unwrap();
    assert_eq!((all.damaged, all.all.len()), (vec![new[0].name.clone()], 30));
    // It goes when the backups of its time go.
    let mut folder = open(&d.0, &of(7, ""), Room::Bytes(0)).unwrap();
    folder.keep(1, &BTreeSet::new()).unwrap();
    assert!(!list.exists() && folder.backups().damaged.is_empty() && folder.backups().all.len() == 1);
}

#[test]
fn a_folder_that_isnt_ours_stays_as_it_is() {
    let d = dir("others");
    std::fs::create_dir(&d.0).unwrap();
    std::fs::write(d.0.join("holiday.jpg"), "a beach").unwrap();
    let refused = |of: &Of, why: &str| {
        let said = open(&d.0, of, Room::Bytes(0)).err().unwrap().to_string();
        assert!(said.contains(why), "{said}");
    };
    refused(&of(7, ""), "not_a_backup_folder");
    assert_eq!(std::fs::read_dir(&d.0).unwrap().count(), 1);
    std::fs::remove_file(d.0.join("holiday.jpg")).unwrap();
    // Hidden files are somebody's too.
    for (name, text) in [(".gitignore", "node_modules/\n"), (".env", "KEY=1")] {
        std::fs::write(d.0.join(name), text).unwrap();
        refused(&of(7, ""), "not_a_backup_folder");
        assert!(std::fs::read_to_string(d.0.join(name)).unwrap() == text && std::fs::read_dir(&d.0).unwrap().count() == 1);
        std::fs::remove_file(d.0.join(name)).unwrap();
    }
    // One that was begun when the machine stopped is ours.
    std::fs::write(d.0.join(".gitignore"), "*\n").unwrap();
    std::fs::write(d.0.join("README.txt"), "").unwrap();
    std::fs::create_dir(d.0.join("lost+found")).unwrap();

    let folder = open(&d.0, &of(7, ""), Room::Bytes(0)).unwrap();
    refused(&of(7, ""), "backup_running");
    let mut run = folder.begin(DAY).unwrap();
    fill(&mut run, &table(&mut Dice(1), 100)).unwrap();
    let name = run.done(json!({})).unwrap().name;
    drop(folder);
    refused(&of(8, ""), "backups_of_another_brain");

    // Of a later program: nothing is changed, and nothing of it is removed.
    let list = d.0.join(format!("{name}.backup"));
    let mut bytes = std::fs::read(&list).unwrap();
    bytes.truncate(bytes.len() - 32);
    let at = bytes.windows(10).position(|w| w == b"\"format\":1").unwrap() + 9;
    bytes[at] = b'9';
    let sum = <sha2::Sha256 as sha2::Digest>::digest(&bytes);
    bytes.extend_from_slice(&sum);
    std::fs::write(&list, &bytes).unwrap();
    refused(&of(7, ""), "backup_newer");
    assert!(Backups::read(&d.0).err().unwrap().to_string().contains("backup_newer"));
    assert!(std::fs::read(&list).unwrap() == bytes && pieces(&d.0).len() == 1);
}

#[test]
fn room_on_the_disk_is_left_free() {
    let d = dir("room");
    let was = table(&mut Dice(9), 3000);
    {
        let folder = open(&d.0, &of(7, ""), Room::Bytes(0)).unwrap();
        let mut run = folder.begin(DAY).unwrap();
        fill(&mut run, &was).unwrap();
        run.done(json!({})).unwrap();
    }
    let mut folder = open(&d.0, &of(7, ""), Room::Bytes(u64::MAX)).unwrap();
    let mut run = folder.begin(2 * DAY).unwrap();
    let e = fill(&mut run, &table(&mut Dice(10), 30_000)).and_then(|()| run.done(json!({})).map(drop)).unwrap_err();
    assert!(is_no_room(&e), "{e}");
    // Nothing of it stays, and the only one there is isn't given up.
    assert_eq!((pieces(&d.0).len(), folder.remove_oldest(&BTreeSet::new()).unwrap()), (1, None));
    assert!(read(&d.0, &folder.backups().all[0].name).unwrap() == was);
}
