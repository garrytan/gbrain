//! Served link writers maintain relationship state in their own transaction.
mod common;
use common::TempDir;
use gbrain_store::link_queries::{
    ApplyTemporalInput, DerivedItem, EvidenceInput, PageRef, RemoveBySourceOptions, StateWrite,
};
use gbrain_store::links::{AddLinkOptions, LinkBatchInput, RemoveLinkOptions};
use gbrain_store::redb_kv::RedbKv;
use gbrain_store::{OpenOptions, Store, SystemEnv};
use serde::de::DeserializeOwned;
use serde_json::{Value, json};
use std::sync::Arc;
fn de<T: DeserializeOwned>(v: Value) -> T {
    serde_json::from_value(v).unwrap()
}
struct Brain {
    _dir: TempDir,
    s: Store,
    f: u64,
    t: u64,
}
impl Brain {
    fn new() -> Self {
        let dir = TempDir::new("link-refresh");
        let kv = Arc::new(RedbKv::open_path(&dir.path().join("records.redb")).unwrap());
        let s = Store::open_kv(kv, Arc::new(SystemEnv), OpenOptions::default()).unwrap();
        let mut ids = Vec::new();
        for slug in ["notes/one", "notes/two", "notes/three"] {
            let p = s
                .put_page(
                    slug,
                    &de(json!({"type":"note","title":slug,"compiled_truth":"body"})),
                    &de(json!({"index":false})),
                )
                .unwrap();
            ids.push(p["id"].as_u64().unwrap());
        }
        Self {
            _dir: dir,
            s,
            f: ids[0],
            t: ids[1],
        }
    }
    fn rows(&self, f: u64, t: u64, ty: &str) -> Value {
        let input: EvidenceInput = de(
            json!({"keys":[{"from_page_id":f,"to_page_id":t,"link_type":ty}],"originPolicy":{"honorAliases":true,"entityPrivacy":true,"ownerOnly":"fn"}}),
        );
        serde_json::to_value(self.s.read_link_relationship_evidence(&input).unwrap()).unwrap()["existing"].clone()
    }
    fn seed(&self) {
        self.s
            .add_link(
                "notes/one",
                "notes/two",
                &de::<AddLinkOptions>(json!({"linkType":"advises","linkSource":"markdown"})),
            )
            .unwrap();
        // Seed state independently: a broken add writer cannot hide a broken delete writer.
        let rows:Vec<Value> = ["all","world"].iter().map(|scope| json!({"from_page_id":self.f,"to_page_id":self.t,"link_type":"advises","scope":scope,"source_id":"default","semantics":"state","valid_ranges":"{(,)}","status_now":"live","first_start":null,"last_start":null,"last_end":null,"undated_present":1,"undated_past":0,"disputed":false,"recorded_at":"2020-01-01T00:00:00.000Z","retired_at":null,"evidence_hash":"seed"})).collect();
        self.s
            .write_link_relationship_state(&de::<StateWrite>(
                json!({"upserts":rows,"removals":[],"changed":2}),
            ))
            .unwrap();
        assert_eq!(
            self.rows(self.f, self.t, "advises")
                .as_array()
                .unwrap()
                .len(),
            2
        );
    }
    fn item(&self, slug: &str, to: &str, ty: &str) -> DerivedItem {
        let p = self
            .s
            .read_page_snapshot(slug, &Default::default())
            .unwrap()
            .unwrap();
        let src = self.s.get_source_by_id("default").unwrap().unwrap();
        de(
            json!({"origin":{"slug":slug,"sourceId":"default","expectedRevision":p["revision"],"sourceIncarnation":src.incarnation},"producers":["markdown"],"rows":[{"from_slug":slug,"to_slug":to,"link_type":ty,"link_source":"markdown","from_source_id":"default","to_source_id":"default","origin_source_id":"default"}]}),
        )
    }
}
#[test]
fn add_link_refreshes() {
    let b = Brain::new();
    b.s.add_link(
        "notes/one",
        "notes/two",
        &de::<AddLinkOptions>(json!({"linkType":"advises"})),
    )
    .unwrap();
    assert_eq!(b.rows(b.f, b.t, "advises").as_array().unwrap().len(), 2);
}
#[test]
fn add_links_batch_refreshes() {
    let b = Brain::new();
    let rows: Vec<LinkBatchInput> = de(
        json!([{"from_slug":"notes/one","to_slug":"notes/two","link_type":"founded"},{"from_slug":"notes/one","to_slug":"notes/two","link_type":"advises"}]),
    );
    assert_eq!(b.s.add_links_batch(&rows).unwrap(), 2);
    assert_eq!(b.rows(b.f, b.t, "founded").as_array().unwrap().len(), 2);
    assert_eq!(b.rows(b.f, b.t, "advises").as_array().unwrap().len(), 2);
}
#[test]
fn remove_link_refreshes() {
    let b = Brain::new();
    b.seed();
    assert_eq!(
        b.s.remove_link("notes/one", "notes/two", &RemoveLinkOptions::default())
            .unwrap(),
        1
    );
    assert_eq!(b.rows(b.f, b.t, "advises"), json!([]));
}
#[test]
fn replace_derived_link_refreshes() {
    let b = Brain::new();
    b.seed();
    b.s.replace_derived_links(&[b.item("notes/one", "notes/two", "founded")])
        .unwrap();
    assert_eq!(b.rows(b.f, b.t, "advises"), json!([]));
    assert_eq!(b.rows(b.f, b.t, "founded").as_array().unwrap().len(), 2);
}
#[test]
fn replace_derived_links_batch_refreshes() {
    let b = Brain::new();
    b.seed();
    b.s.replace_derived_links(&[
        b.item("notes/one", "notes/two", "founded"),
        b.item("notes/two", "notes/one", "advises"),
    ])
    .unwrap();
    assert_eq!(b.rows(b.f, b.t, "advises"), json!([]));
    assert_eq!(b.rows(b.f, b.t, "founded").as_array().unwrap().len(), 2);
    assert_eq!(b.rows(b.t, b.f, "advises").as_array().unwrap().len(), 2);
}
#[test]
fn remove_links_by_pages_and_source_refreshes() {
    let b = Brain::new();
    b.seed();
    let pages: Vec<PageRef> = de(json!([{"slug":"notes/one","source_id":"default"}]));
    let opts: RemoveBySourceOptions = de(json!({"linkSource":"markdown"}));
    assert_eq!(
        b.s.remove_links_by_pages_and_source(&pages, &opts).unwrap(),
        1
    );
    assert_eq!(b.rows(b.f, b.t, "advises"), json!([]));
}

#[test]
fn later_derived_origin_failure_rolls_back_links_and_state() {
    let b = Brain::new();
    b.seed();
    let before = b.rows(b.f, b.t, "advises");
    let mut bad = b.item("notes/two", "notes/one", "advises");
    bad.origin.expected_revision = Some("00000000-0000-4000-8000-000000000000".into());
    assert!(
        b.s.replace_derived_links(&[b.item("notes/one", "notes/two", "founded"), bad])
            .is_err()
    );
    assert_eq!(b.rows(b.f, b.t, "advises"), before);
    assert_eq!(b.rows(b.f, b.t, "founded"), json!([]));
    let ev: EvidenceInput = de(
        json!({"keys":[{"from_page_id":b.f,"to_page_id":b.t,"link_type":"advises"}],"originPolicy":{"honorAliases":true,"entityPrivacy":true,"ownerOnly":"fn"}}),
    );
    assert_eq!(
        b.s.read_link_relationship_evidence(&ev)
            .unwrap()
            .assertions
            .len(),
        1
    );
}
#[test]
fn refresh_failure_rolls_back_the_link_mutation() {
    let b = Brain::new();
    let opts: AddLinkOptions =
        de(json!({"linkType":"advises","refresh":{"semantics":{"advises":"invalid"}}}));
    assert!(b.s.add_link("notes/one", "notes/two", &opts).is_err());
    assert_eq!(
        b.s.get_links("notes/one", &Default::default())
            .unwrap()
            .len(),
        0
    );
    assert_eq!(b.rows(b.f, b.t, "advises"), json!([]));
}
#[test]
fn private_origin_never_creates_world_state() {
    let b = Brain::new();
    b.s.put_page("notes/three",&de(json!({"type":"note","title":"private origin","compiled_truth":"body","frontmatter":{"visibility":"private"}})),&de(json!({"index":false}))).unwrap();
    let opts: AddLinkOptions = de(json!({"linkType":"advises","originSlug":"notes/three"}));
    b.s.add_link("notes/one", "notes/two", &opts).unwrap();
    let rows = b.rows(b.f, b.t, "advises");
    assert_eq!(rows.as_array().unwrap().len(), 1);
    assert_eq!(rows[0]["scope"], "all");
}
#[test]
fn pack_override_and_brain_isolation_are_per_call() {
    let a = Brain::new();
    let b = Brain::new();
    let opts: AddLinkOptions = de(
        json!({"linkType":"works_at","refresh":{"semantics":{"works_at":"event","reports_to":"state"},"originPolicy":{"honorAliases":true,"entityPrivacy":true,"ownerOnly":"fn"}}}),
    );
    a.s.add_link("notes/one", "notes/two", &opts).unwrap();
    b.s.add_link(
        "notes/one",
        "notes/two",
        &de::<AddLinkOptions>(json!({"linkType":"reports_to"})),
    )
    .unwrap();
    assert_eq!(a.rows(a.f, a.t, "works_at").as_array().unwrap().len(), 2);
    assert_eq!(b.rows(b.f, b.t, "reports_to"), json!([]));
    a.s.add_link(
        "notes/one",
        "notes/two",
        &de::<AddLinkOptions>(
            json!({"linkType":"reports_to","refresh":{"semantics":{"reports_to":"state"}}}),
        ),
    )
    .unwrap();
    assert_eq!(a.rows(a.f, a.t, "reports_to").as_array().unwrap().len(), 2);
}

#[test]
fn uppercase_derived_origin_refreshes_the_published_links() {
    let b = Brain::new();
    let mut item = b.item("notes/one", "notes/two", "advises");
    item.origin.slug = "NOTES/ONE".into();
    b.s.replace_derived_links(&[item]).unwrap();
    assert_eq!(b.rows(b.f, b.t, "advises").as_array().unwrap().len(), 2);
}

#[test]
fn derived_batch_remove_recreate_resets_recorded_history_in_order() {
    let b = Brain::new();
    b.seed();
    let mut remove = b.item("notes/one", "notes/two", "advises");
    remove.rows.clear();
    let mut recreate = b.item("notes/two", "notes/one", "advises");
    recreate.producers = vec!["frontmatter".into()];
    recreate.rows = de(
        json!([{"from_slug":"notes/one","to_slug":"notes/two","link_type":"advises","link_source":"frontmatter","origin_slug":"notes/two","from_source_id":"default","to_source_id":"default","origin_source_id":"default"}]),
    );
    b.s.replace_derived_links(&[remove, recreate]).unwrap();
    let rows = b.rows(b.f, b.t, "advises");
    assert_eq!(rows.as_array().unwrap().len(), 2);
    assert!(
        rows.as_array()
            .unwrap()
            .iter()
            .all(|row| row["recorded_at"] != "2020-01-01T00:00:00.000Z")
    );
}

fn mixed_case_origin_empty_replacement_retires_with_past_evidence(batch: bool) {
    let b = Brain::new();
    b.s.add_link(
        "notes/one",
        "notes/two",
        &de::<AddLinkOptions>(json!({"linkType":"advises","linkSource":"markdown"})),
    )
    .unwrap();
    b.s.add_link(
        "notes/one",
        "notes/two",
        &de::<AddLinkOptions>(
            json!({"linkType":"advises","linkSource":"frontmatter","originSlug":"notes/three"}),
        ),
    )
    .unwrap();
    let origin_id =
        b.s.put_page(
            "notes/three",
            &de(json!({"type":"note","title":"notes/three","compiled_truth":"body"})),
            &de(json!({"index":false})),
        )
        .unwrap()["id"]
            .as_u64()
            .unwrap();
    let past: ApplyTemporalInput = de(
        json!({"pageId":origin_id,"sourceId":"default","tenseRows":[{"from_slug":"notes/one","to_slug":"notes/two","link_type":"advises","link_source":"frontmatter","from_source_id":"default","to_source_id":"default","tense":"past"}],"transitions":[],"explicitTargets":[],"producers":[],"linkTypes":["advises"]}),
    );
    b.s.apply_link_temporal_rows(&past).unwrap();
    let mut remove = b.item("notes/one", "notes/two", "advises");
    remove.origin.slug = "Notes/One".into();
    remove.rows.clear();
    remove.include_frontmatter = false;
    let mut items = vec![remove];
    if batch {
        let mut other = b.item("notes/three", "notes/two", "advises");
        other.rows.clear();
        other.include_frontmatter = false;
        items.push(other);
    }
    b.s.replace_derived_links(&items).unwrap();
    let evidence: EvidenceInput = de(
        json!({"keys":[{"from_page_id":b.f,"to_page_id":b.t,"link_type":"advises"}],"originPolicy":{"honorAliases":true,"entityPrivacy":true,"ownerOnly":"fn"}}),
    );
    let remaining = b.s.read_link_relationship_evidence(&evidence).unwrap();
    assert_eq!(remaining.assertions.len(), 1);
    assert_eq!(remaining.assertions[0].tense, "past");
    let rows = b.rows(b.f, b.t, "advises");
    assert_eq!(rows.as_array().unwrap().len(), 2);
    for row in rows.as_array().unwrap() {
        assert!(!row["retired_at"].is_null());
    }
}
#[test]
fn mixed_case_single_empty_replacement_retires_with_past_evidence() {
    mixed_case_origin_empty_replacement_retires_with_past_evidence(false);
}
#[test]
fn mixed_case_batch_empty_replacement_retires_with_past_evidence() {
    mixed_case_origin_empty_replacement_retires_with_past_evidence(true);
}

#[test]
fn scoped_removal_preserves_temporal_keep_pairs_other_producers_and_sources() {
    let b = Brain::new();
    b.s.upsert_source(&de(json!({"id":"refresh-alt","name":"refresh-alt"})))
        .unwrap();
    let mut ids = Vec::new();
    for slug in ["notes/one", "notes/two"] {
        let p =
            b.s.put_page(
                slug,
                &de(json!({"type":"note","title":slug,"compiled_truth":"body"})),
                &de(json!({"sourceId":"refresh-alt","index":false})),
            )
            .unwrap();
        ids.push(p["id"].as_u64().unwrap());
    }
    let links: Vec<LinkBatchInput> = de(json!([
      {"from_slug":"notes/one","to_slug":"notes/two","link_type":"advises","link_source":"markdown"},
      {"from_slug":"notes/one","to_slug":"notes/two","link_type":"advises","link_source":"frontmatter","origin_slug":"notes/three"},
      {"from_slug":"notes/one","to_slug":"notes/three","link_type":"works_at","link_source":"markdown","link_kind":"typed_ner"},
      {"from_slug":"notes/one","to_slug":"notes/two","link_type":"advises","link_source":"markdown","from_source_id":"refresh-alt","to_source_id":"refresh-alt"}]));
    b.s.add_links_batch(&links).unwrap();
    let third =
        b.s.put_page(
            "notes/three",
            &de(json!({"type":"note","title":"notes/three","compiled_truth":"body"})),
            &de(json!({"index":false})),
        )
        .unwrap()["id"]
            .as_u64()
            .unwrap();
    let kept = b.rows(b.f, third, "works_at");
    let alt = b.rows(ids[0], ids[1], "advises");
    let pages: Vec<PageRef> = de(json!([{"slug":"notes/one","source_id":"default"}]));
    let opts: RemoveBySourceOptions = de(
        json!({"linkSource":"markdown","keepTypedNerPairs":[{"from_slug":"notes/one","to_slug":"notes/three","from_source_id":"default","to_source_id":"default"}]}),
    );
    assert_eq!(
        b.s.remove_links_by_pages_and_source(&pages, &opts).unwrap(),
        1
    );
    assert_eq!(b.rows(b.f, b.t, "advises").as_array().unwrap().len(), 2);
    assert_eq!(b.rows(b.f, third, "works_at"), kept);
    assert_eq!(kept.as_array().unwrap().len(), 2);
    assert_eq!(b.rows(ids[0], ids[1], "advises"), alt);
    assert_eq!(alt.as_array().unwrap().len(), 2);
}

#[test]
fn private_origin_cannot_disable_world_entity_privacy() {
    let b = Brain::new();
    b.s.put_page("notes/three",&de(json!({"type":"note","title":"private","compiled_truth":"body","frontmatter":{"visibility":"private"}})),&de(json!({"index":false}))).unwrap();
    b.s.add_link("notes/one","notes/two",&de::<AddLinkOptions>(json!({"linkType":"advises","originSlug":"notes/three","refresh":{"originPolicy":{"honorAliases":true,"entityPrivacy":false}}}))).unwrap();
    let rows = b.rows(b.f, b.t, "advises");
    assert_eq!(rows.as_array().unwrap().len(), 1);
    assert_eq!(rows[0]["scope"], "all");
}
#[test]
fn duplicate_batch_leaves_relationship_state_unchanged() {
    let b = Brain::new();
    b.seed();
    let before = b.rows(b.f, b.t, "advises");
    let rows: Vec<LinkBatchInput> = de(
        json!([{"from_slug":"notes/one","to_slug":"notes/two","link_type":"advises","link_source":"markdown"}]),
    );
    assert_eq!(b.s.add_links_batch(&rows).unwrap(), 0);
    assert_eq!(b.rows(b.f, b.t, "advises"), before);
}

#[test]
fn retired_attended_origin_refusal_preserves_relationship_state() {
    let b = Brain::new();
    b.s.put_page("notes/one",&de(json!({"type":"meeting","title":"Retired","compiled_truth":"body","frontmatter":{"canonical":false}})),&de(json!({"index":false}))).unwrap();
    b.s.put_page(
        "notes/two",
        &de(json!({"type":"person","title":"Person","compiled_truth":"body"})),
        &de(json!({"index":false})),
    )
    .unwrap();
    b.s.add_link(
        "notes/one",
        "notes/two",
        &de::<AddLinkOptions>(
            json!({"linkType":"attended","linkSource":"frontmatter","originSlug":"notes/one"}),
        ),
    )
    .unwrap();
    let rows:Vec<Value>=["all","world"].iter().map(|scope|json!({"from_page_id":b.f,"to_page_id":b.t,"link_type":"attended","scope":scope,"source_id":"default","semantics":"event","valid_ranges":"{(,)}","status_now":"live","first_start":null,"last_start":null,"last_end":null,"undated_present":1,"undated_past":0,"disputed":false,"recorded_at":"2020-01-01T00:00:00.000Z","retired_at":null,"evidence_hash":"attendance-seed"})).collect();
    b.s.write_link_relationship_state(&de::<StateWrite>(
        json!({"upserts":rows,"removals":[],"changed":2}),
    ))
    .unwrap();
    let before = b.rows(b.f, b.t, "attended");
    for batch in [false, true] {
        let item = b.item("notes/one", "notes/two", "attended");
        let mut items = vec![item];
        if batch {
            let mut second = b.item("notes/three", "notes/two", "related");
            second.rows.clear();
            items.insert(0, second);
        }
        let err = b.s.replace_derived_links(&items).unwrap_err();
        assert!(err.to_string().contains("attendance_retired"));
        assert_eq!(b.rows(b.f, b.t, "attended"), before);
    }
}
