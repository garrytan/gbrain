//! `matchTextsToWebsearch(texts, query)`: whether each text matches a websearch query by the keyword statement's
//! chunk match, `to_tsvector('english', gbrain_fts_input(text)) @@ websearch_to_tsquery('english', $q)`
//! ([`super::chunk_search`]). Reads nothing from the store: the caller re-checks a keyword hit after it removed text
//! the reader may not see (src/core/search/evidence.ts).

use super::tsearch::{fts_input, to_tsvector, ts_matches, websearch_to_tsquery, with_query_stack};
use crate::Store;
use crate::error::Result;

impl Store {
    /// One flag per text, in text order.
    pub fn match_texts_to_websearch(&self, texts: &[String], query: &str) -> Result<Vec<bool>> {
        let q = websearch_to_tsquery(query)?;
        with_query_stack(q.items.len(), || {
            texts
                .iter()
                .map(|text| Ok(ts_matches(&to_tsvector(&fts_input(text))?, &q)))
                .collect()
        })
    }
}

#[cfg(test)]
mod tests {
    use crate::test_support::store;

    #[test]
    fn stems_stopwords_and_negation_decide_the_match() {
        let store = store();
        let texts = [
            "One study of a city where teams manage work.".to_string(),
            "Nothing here.".to_string(),
        ];
        let m = |q: &str| store.match_texts_to_websearch(&texts, q).unwrap();
        assert_eq!(m("studies cities management"), vec![true, false]);
        assert_eq!(m("the work -excluded"), vec![true, false]);
        assert_eq!(m("work -teams"), vec![false, false]);
        assert_eq!(m("\"manage work\""), vec![true, false]);
        assert_eq!(m("zqnowhere or nothing"), vec![false, true]);
    }
}
