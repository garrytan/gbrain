//! The folders that `gbrain.yml` keeps out of Git, with the examples that the other engines are tested with (`test/gbrain-yml-examples.test.ts`).

use gbrain_pages::storage::DbOnly;
use serde_json::Value;

#[test]
fn gbrain_yml_is_read_as_on_the_other_engines() {
    let all: Vec<Value> = serde_json::from_str(include_str!("../../../../../test/fixtures/gbrain-yml/examples.json")).unwrap();
    for e in all {
        let folders = DbOnly::read(e["text"].as_str().unwrap());
        assert_eq!(folders.is_err(), e["refused"] == true, "{}: {folders:?}", e["why"]);
        let Ok(folders) = folders else { continue };
        for (list, is_out) in [("out", true), ("in", false)] {
            for path in e[list].as_array().unwrap() {
                assert_eq!(folders.has(path.as_str().unwrap()), is_out, "{}: {path} with {folders:?}", e["why"]);
            }
        }
    }
}
