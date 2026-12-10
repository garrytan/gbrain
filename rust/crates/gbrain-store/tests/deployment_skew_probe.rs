//! Cross-build reproduction: create with the new engine, then open with the old engine.
use gbrain_store::{OpenOptions, Store};
use serde_json::{Value, json};
fn arg<T: serde::de::DeserializeOwned>(v: Value) -> T {
    serde_json::from_value(v).unwrap()
}
#[test]
fn an_older_build_cannot_write_a_native_purge_hash_into_a_new_en_us_seed() {
    let Ok(dir) = std::env::var("SKEW_STORE") else {
        return;
    };
    if std::env::var("SKEW_CREATE").is_ok() {
        let s = Store::open_dir(std::path::Path::new(&dir), OpenOptions::default()).unwrap();
        s.configure_seed_fingerprint_context("skew-proof", "en-us-v1")
            .unwrap();
        s.import_relation("skew-proof", "sources", vec![]).unwrap();
        let ids=s.insert_facts(&arg(json!({"sourceId":"default","rows":[{"fact":"Ⓐlpha Beta.","visibility":"private","source":"mcp:put_page"}]}))).unwrap();
        println!(
            "NEW_SEED format={} id={}",
            s.info().format_version,
            ids["ids"][0]
        );
        return;
    }
    let before: Vec<_> = ["FORMAT", "records.redb"]
        .iter()
        .map(|name| std::fs::read(std::path::Path::new(&dir).join(name)).unwrap())
        .collect();
    let s = match Store::open_dir(std::path::Path::new(&dir), OpenOptions::default()) {
        Err(e) => {
            println!("OLD_REFUSAL code={} message={}", e.code, e.message);
            assert_eq!(e.code, "format_unknown");
            let after: Vec<_> = ["FORMAT", "records.redb"]
                .iter()
                .map(|name| std::fs::read(std::path::Path::new(&dir).join(name)).unwrap())
                .collect();
            assert_eq!(before, after, "old refusal must not write");
            return;
        }
        Ok(s) => s,
    };
    if std::env::var("SKEW_VERIFY").is_ok() {
        let blocked = s
            .is_fact_purged("default", "private", "Ⓐlpha Beta.", None)
            .unwrap();
        println!("NEW_ENGINE_PURGED_CLAIM_BLOCKED={blocked}");
        assert!(
            blocked,
            "the old build's purge must still block the original claim under the new fold"
        );
        return;
    }
    let target = s
        .load_purge_target(&arg(json!({"sourceId":"default","id":1})))
        .unwrap();
    let hash = target["fact_hash"].as_str().unwrap();
    s.insert_fact_purge(&arg(
        json!({"sourceId":"default","visibility":"private","subject":"*","factHash":hash}),
    ))
    .unwrap();
    println!(
        "OLD_OPEN_AND_WRITE format={} purge_hash={}",
        s.info().format_version,
        hash
    );
    assert_eq!(
        hash, "cd57259eaff5d4e5cfd1628ed5da065f1b98afdfb79ca296b57174dbbe95d0f9",
        "an older build wrote the wrong fold into a newly seeded store"
    );
}
