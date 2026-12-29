//! The first results in a better order, if the host has a model for it. The engine calls none: it says which passages this caller's question
//! found, and is asked the same again with the order that the model gave them.

use crate::fuse::{Entry, never_rising};
use crate::gate::Gate;
use crate::lookup::{date, stays_here};
use gbrain_records::rows::Page;
use gbrain_records::store::Result;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;

#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Rerank {
    /// So many passages can change places.
    pub first: usize,
    /// The best one first, by `Passage::id`. None: the answer says which there are.
    #[serde(default)]
    pub order: Option<Vec<String>>,
}

/// What the model reads. For the host only.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Passage {
    /// Its page as it is now, and its place in it. With another text it has another one.
    pub id: String,
    pub title: String,
    pub text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub date: Option<String>,
}

/// The first passages, each with its place in `ranked`. All of them were read through the gate. A page that its owner keeps from the embedding
/// model isn't among them, and stays where it is.
fn first(gate: &Gate, first: usize, ranked: &[Entry], pages: &HashMap<u32, Option<Page>>) -> Result<Vec<(usize, Passage)>> {
    let mut out = Vec::new();
    for (place, e) in ranked.iter().enumerate() {
        if out.len() == first {
            break;
        }
        let Some(Some(page)) = pages.get(&e.page) else { continue };
        if stays_here(page) {
            continue;
        }
        if let Some(text) = gate.passages(e.page)?.get(e.chunk as usize) {
            let id = format!("{}\n{}\n{}\n{}", page.source, page.slug, page.revision, e.chunk);
            out.push((place, Passage { id, title: page.title.clone(), text: text.clone(), date: date(page).map(String::from) }));
        }
    }
    Ok(out)
}

/// Puts the first passages in the order that was given, or says which they are. One that changed, came or was closed since then isn't in the order:
/// the others change places among themselves.
pub fn rerank(gate: &Gate, ask: &Rerank, ranked: &mut [Entry], pages: &HashMap<u32, Option<Page>>) -> Result<Vec<Passage>> {
    let passages = first(gate, ask.first, ranked, pages)?;
    let Some(order) = &ask.order else {
        return Ok(passages.into_iter().map(|(_, p)| p).collect());
    };
    let rank: HashMap<&str, usize> = order.iter().enumerate().map(|(at, id)| (id.as_str(), at)).collect();
    let mut known: Vec<(usize, usize)> = passages.iter().filter_map(|(place, p)| Some((*rank.get(p.id.as_str())?, *place))).collect();
    let places: Vec<usize> = known.iter().map(|k| k.1).collect();
    known.sort_unstable();
    let moved: Vec<Entry> = known.iter().map(|k| ranked[k.1].clone()).collect();
    for (place, e) in places.into_iter().zip(moved) {
        ranked[place] = e;
    }
    never_rising(ranked);
    Ok(vec![])
}
