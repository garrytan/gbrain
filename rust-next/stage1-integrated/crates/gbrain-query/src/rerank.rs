//! Optional: a model on this machine puts the first results in a better order. Any trouble with it leaves the order as it was.

use crate::fuse::{Entry, never_rising};
use crate::gate::Gate;
use crate::{Answer, shown_text};
use gbrain_records::store::{Error, Result};
use gbrain_steps::rerank::{Reranked, Reranker, order};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::io::{ErrorKind, Read, Write};
use std::net::{SocketAddr, TcpStream, ToSocketAddrs};
use std::sync::Arc;
use std::time::Duration;

/// How many passages are read again. More pages would only be read, never shown, by most questions.
const DEPTH: usize = 25;
/// As much of a passage as the model gets, in bytes.
const TEXT_MOST: usize = 6000;
const REPLY_MOST: u64 = 1 << 20;

/// A `/rerank` endpoint as `llama-server` and others have it.
#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Model {
    /// `http://` on this machine. Notes don't leave it.
    pub url: String,
    pub name: String,
    pub wait_ms: u64,
}

/// What came of it.
#[derive(Clone, Debug, Default, PartialEq, Serialize)]
pub struct Reranking {
    /// `off`, `done`, or `kept`: the order stayed as it was.
    pub state: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub why: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
}

struct Endpoint {
    at: Vec<SocketAddr>,
    host: String,
    path: String,
    model: Model,
}

impl Model {
    fn endpoint(&self) -> Result<Endpoint> {
        let no = |why: &str| Error::Refused(format!("rerank_url: {why}"));
        let rest = self.url.strip_prefix("http://").ok_or_else(|| no("it must start with http://"))?;
        let (host, path) = rest.split_once('/').unwrap_or((rest, ""));
        let at: Vec<SocketAddr> = host.to_socket_addrs().map_err(|_| no("it must name a host and a port"))?.collect();
        if at.is_empty() || at.iter().any(|a| !a.ip().is_loopback()) {
            return Err(no("the reranker must run on this machine"));
        }
        if self.url.chars().any(|c| c.is_control() || c.is_whitespace()) {
            return Err(no("it has a space in it"));
        }
        Ok(Endpoint { at, host: host.into(), path: format!("/{path}"), model: self.clone() })
    }
}

impl Reranker for Endpoint {
    fn scores(&self, question: &str, texts: &[String]) -> std::result::Result<Vec<f64>, &'static str> {
        let trouble = |e: std::io::Error| if matches!(e.kind(), ErrorKind::TimedOut | ErrorKind::WouldBlock) { "timeout" } else { "unreachable" };
        let wait = Duration::from_millis(self.model.wait_ms.max(1));
        let mut to = self.at.iter().find_map(|at| TcpStream::connect_timeout(at, wait).ok()).ok_or("unreachable")?;
        to.set_read_timeout(Some(wait)).and_then(|()| to.set_write_timeout(Some(wait))).map_err(trouble)?;
        let body = json!({ "model": self.model.name, "query": question, "documents": texts }).to_string();
        // 1.0, so the reply comes in one piece.
        let head = format!(
            "POST {} HTTP/1.0\r\nHost: {}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
            self.path,
            self.host,
            body.len()
        );
        to.write_all(head.as_bytes()).and_then(|()| to.write_all(body.as_bytes())).map_err(trouble)?;
        let mut reply = Vec::new();
        to.take(REPLY_MOST).read_to_end(&mut reply).map_err(trouble)?;
        let end = reply.windows(4).position(|w| w == b"\r\n\r\n").ok_or("malformed_shape")?;
        if reply.split(|b| *b == b' ').nth(1) != Some(b"200") {
            return Err("provider_error");
        }
        let reply: Value = serde_json::from_slice(&reply[end + 4..]).map_err(|_| "malformed_shape")?;
        let mut scores = vec![f64::NAN; texts.len()];
        for r in reply["results"].as_array().ok_or("malformed_shape")? {
            let (at, score) = (r["index"].as_u64(), r["relevance_score"].as_f64());
            let place = at.and_then(|at| scores.get_mut(at as usize)).ok_or("malformed_shape")?;
            *place = score.ok_or("malformed_shape")?;
        }
        Ok(scores)
    }
}

/// Puts the first passages in the model's order. It sees only what this caller may.
pub fn rerank(gate: &Gate, question: &str, model: Option<&Model>, ranked: &mut [Entry], answer: &mut Answer) -> Result<()> {
    let Some(model) = model else {
        answer.rerank = Reranking { state: "off", ..Reranking::default() };
        return Ok(());
    };
    let endpoint: Arc<dyn Reranker> = Arc::new(model.endpoint()?);
    let (mut places, mut texts) = (Vec::new(), Vec::new());
    for (place, e) in ranked.iter().enumerate() {
        if places.len() == DEPTH {
            break;
        }
        let chunks = gate.chunks(e.page)?;
        if let Some(text) = chunks.get(e.chunk as usize).and_then(|c| shown_text(c, gate.local())) {
            places.push(place);
            texts.push(text[..text.floor_char_boundary(TEXT_MOST)].to_owned());
        }
    }
    let (order, what) = order(Some(&endpoint), question, &texts, DEPTH, Duration::from_millis(model.wait_ms));
    let (state, why) = match what {
        Reranked::Done => ("done", None),
        Reranked::Off => ("off", None),
        Reranked::Kept(why) => ("kept", Some(why)),
    };
    if state == "done" {
        let mut first: Vec<Option<Entry>> = places.iter().map(|p| Some(ranked[*p].clone())).collect();
        for (place, from) in places.iter().zip(order) {
            ranked[*place] = first[from].take().expect("an order has each position once");
        }
        never_rising(ranked);
    }
    if let Some(why) = why.filter(|w| *w != "too_few") {
        answer.note("rerank_failed", why);
    }
    answer.rerank = Reranking { state, why, model: Some(model.name.clone()) };
    Ok(())
}
