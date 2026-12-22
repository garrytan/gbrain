//! Optional reordering of the first results by a local model. It can only change their order.

use std::sync::Arc;
use std::sync::mpsc;
use std::thread;
use std::time::Duration;

/// A local model that says how well each text answers the question. Higher is better.
pub trait Reranker: Send + Sync + 'static {
    fn scores(&self, question: &str, texts: &[String]) -> Result<Vec<f64>, String>;
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Reranked {
    Off,
    Done,
    /// The earlier order was kept, and why.
    Kept(String),
}

/// The new order of `texts`, as positions, and what happened. Only the first `depth` can move. Equal scores keep their order.
///
/// If the model fails, is too slow, or doesn't return one usable score for each text, the order stays as it was.
pub fn order(model: Option<&Arc<dyn Reranker>>, question: &str, texts: &[String], depth: usize, wait: Duration) -> (Vec<usize>, Reranked) {
    let mut order: Vec<usize> = (0..texts.len()).collect();
    let Some(model) = model else {
        return (order, Reranked::Off);
    };
    let head = texts[..depth.min(texts.len())].to_vec();
    if head.len() < 2 {
        return (order, Reranked::Kept("fewer than two results".into()));
    }
    let count = head.len();
    let (send, receive) = mpsc::channel();
    let (model, question) = (Arc::clone(model), question.to_owned());
    // A model that hangs keeps this thread, not the caller.
    let started = thread::Builder::new().name("rerank".into()).spawn(move || drop(send.send(model.scores(&question, &head))));
    let kept = |why: String| ((0..texts.len()).collect(), Reranked::Kept(why));
    if let Err(e) = started {
        return kept(format!("the reranker didn't start: {e}"));
    }
    let scores = match receive.recv_timeout(wait) {
        Ok(Ok(scores)) => scores,
        Ok(Err(why)) => return kept(why),
        Err(mpsc::RecvTimeoutError::Timeout) => {
            return kept(format!("no answer within {} ms", wait.as_millis()));
        }
        Err(mpsc::RecvTimeoutError::Disconnected) => return kept("the reranker stopped".into()),
    };
    if scores.len() != count || scores.iter().any(|s| !s.is_finite()) {
        return kept(format!("{} usable scores for {count} results", scores.iter().filter(|s| s.is_finite()).count()));
    }
    order[..count].sort_by(|a, b| scores[*b].total_cmp(&scores[*a]));
    (order, Reranked::Done)
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Model(Result<Vec<f64>, String>, u64);

    impl Reranker for Model {
        fn scores(&self, _: &str, _: &[String]) -> Result<Vec<f64>, String> {
            thread::sleep(Duration::from_millis(self.1));
            assert!(self.0 != Err("panic".into()), "the model crashed, as this test wants");
            self.0.clone()
        }
    }

    #[test]
    fn whatever_goes_wrong_the_order_stays() {
        let texts: Vec<String> = ["a", "b", "c", "d"].map(String::from).to_vec();
        let run = |model: Model| {
            let model: Arc<dyn Reranker> = Arc::new(model);
            order(Some(&model), "q", &texts, 3, Duration::from_millis(100))
        };
        assert_eq!(run(Model(Ok(vec![0.1, 0.9, 0.9]), 0)), (vec![1, 2, 0, 3], Reranked::Done));
        for bad in [
            Model(Err("no".into()), 0),
            Model(Err("panic".into()), 0),
            Model(Ok(vec![0.1, 0.9, 0.9]), 400),
            Model(Ok(vec![]), 0),
            Model(Ok(vec![0.1, f64::NAN, 0.9]), 0),
            Model(Ok(vec![0.1; 4]), 0),
        ] {
            let (order, what) = run(bad);
            assert_eq!(order, [0, 1, 2, 3]);
            assert!(matches!(what, Reranked::Kept(_)), "{what:?}");
        }
        assert_eq!(order(None, "q", &texts, 3, Duration::ZERO), (vec![0, 1, 2, 3], Reranked::Off));
    }
}
