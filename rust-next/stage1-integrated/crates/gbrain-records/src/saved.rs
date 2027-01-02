//! What the store keeps in memory about each page, as one row on disk. A start reads these rows and nothing else.

use crate::rows::Page;
use crate::store::{Error, Result, number, seal, unseal};

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
#[repr(u8)]
pub enum State {
    /// Never there, or purged.
    #[default]
    Gone = 0,
    Deleted = 1,
    /// Deleted along with a page it was made from. Nothing brings it back.
    DeletedForGood = 2,
    Live = 3,
}

/// `text` is the save that last changed its text.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Saved {
    pub state: State,
    /// For whoever owns it alone.
    pub private: bool,
    /// Somebody marked a page private that this one was made from. It has no mark of its own then.
    pub closed: bool,
    /// Junk, which is left out of every answer. The page itself can still be read, for somebody to look at it.
    pub quarantined: bool,
    pub kind: String,
    pub source: String,
    pub text: u64,
}
impl Saved {
    /// Whether only its owner reads it, for whatever reason.
    pub fn is_for_its_owner(&self) -> bool {
        self.private || self.closed
    }
    pub fn of(page: &Page) -> Self {
        Self {
            state: match (&page.deleted_at, page.words_purged) {
                (None, _) => State::Live,
                (_, true) => State::DeletedForGood,
                _ => State::Deleted,
            },
            private: page.is_private(),
            closed: false,
            quarantined: page.frontmatter.get("quarantine").is_some(),
            kind: page.kind.clone(),
            source: page.source.clone(),
            text: page.text_lsn,
        }
    }
}

pub fn encode(s: &Saved) -> Vec<u8> {
    let marks = u8::from(s.private) | u8::from(s.quarantined) << 1 | u8::from(s.closed) << 2;
    let mut out = vec![s.state as u8, marks];
    out.extend(s.text.to_be_bytes());
    out.extend((s.kind.len() as u64).to_be_bytes());
    out.extend(s.kind.as_bytes());
    out.extend(s.source.as_bytes());
    seal(out)
}

pub fn decode(b: &[u8]) -> Result<Saved> {
    read(b).ok_or_else(|| Error::Storage("damaged access row".into()))
}
fn read(b: &[u8]) -> Option<Saved> {
    let (head, rest) = unseal(b)?.split_at_checked(18)?;
    let n = usize::try_from(number(&head[10..])).ok()?;
    let (kind, source) = rest.split_at_checked(n)?;
    let text = |b: &[u8]| String::from_utf8(b.to_vec()).ok();
    Some(Saved {
        state: match head[0] {
            1 => State::Deleted,
            2 => State::DeletedForGood,
            3 => State::Live,
            _ => return None,
        },
        private: head[1] & 1 == 1,
        quarantined: head[1] & 2 == 2,
        closed: head[1] & 4 == 4,
        kind: text(kind)?,
        source: text(source)?,
        text: number(&head[2..10]),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_row_comes_back_as_it_was_and_a_damaged_one_is_refused() {
        let row = Saved {
            state: State::DeletedForGood,
            quarantined: true,
            kind: "note".into(),
            source: "s".into(),
            text: 1 << 50,
            ..Saved::default()
        };
        let b = encode(&row);
        assert_eq!(decode(&b).unwrap(), row);
        let row = Saved {
            private: true,
            closed: true,
            quarantined: false,
            ..row
        };
        assert_eq!(decode(&encode(&row)).unwrap(), row);
        for n in 0..b.len() {
            assert!(decode(&b[..n]).is_err(), "cut off at {n}");
        }
        for at in 0..b.len() * 8 {
            let mut b = b.clone();
            b[at / 8] ^= 1 << (at % 8);
            assert!(decode(&b).is_err(), "bit {at}");
        }
        assert!(decode(&[&b[..], &[0]].concat()).is_err());
    }
}
