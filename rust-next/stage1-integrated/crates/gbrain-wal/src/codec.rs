#![forbid(unsafe_code)]

use gbrain_contract::{
    ContractError, DerivedViewKind, EdgeDeltaOp, IncompleteReason, LinkKind, Lsn, PackedEdgeDelta,
    PredicateState, StructuredAssertionRecord, SupersedesEdgeOp, TwoAxisCompletenessHeader,
    WalChunkPayload, WalOp,
};

fn write_u8(buf: &mut Vec<u8>, v: u8) {
    buf.push(v);
}

fn write_u16(buf: &mut Vec<u8>, v: u16) {
    buf.extend_from_slice(&v.to_le_bytes());
}

fn write_u32(buf: &mut Vec<u8>, v: u32) {
    buf.extend_from_slice(&v.to_le_bytes());
}

fn write_u64(buf: &mut Vec<u8>, v: u64) {
    buf.extend_from_slice(&v.to_le_bytes());
}

fn write_i64(buf: &mut Vec<u8>, v: i64) {
    buf.extend_from_slice(&v.to_le_bytes());
}

fn write_str(buf: &mut Vec<u8>, s: &str) {
    let b = s.as_bytes();
    write_u32(buf, b.len() as u32);
    buf.extend_from_slice(b);
}

fn write_opt_str(buf: &mut Vec<u8>, s: &Option<String>) {
    match s {
        None => write_u8(buf, 0),
        Some(v) => {
            write_u8(buf, 1);
            write_str(buf, v);
        }
    }
}

fn write_opt_i64(buf: &mut Vec<u8>, v: Option<i64>) {
    match v {
        None => write_u8(buf, 0),
        Some(x) => {
            write_u8(buf, 1);
            write_i64(buf, x);
        }
    }
}

fn write_opt_u32(buf: &mut Vec<u8>, v: Option<u32>) {
    match v {
        None => write_u8(buf, 0),
        Some(x) => {
            write_u8(buf, 1);
            write_u32(buf, x);
        }
    }
}

fn write_opt_u64(buf: &mut Vec<u8>, v: Option<u64>) {
    match v {
        None => write_u8(buf, 0),
        Some(x) => {
            write_u8(buf, 1);
            write_u64(buf, x);
        }
    }
}

fn write_completeness(buf: &mut Vec<u8>, h: &TwoAxisCompletenessHeader) {
    write_u8(buf, u8::from(h.structured_evidence_completeness));
    write_u8(buf, u8::from(h.originating_document_completeness));
    write_u32(buf, h.incomplete_reasons.len() as u32);
    for r in &h.incomplete_reasons {
        let tag = match r {
            IncompleteReason::InterruptedPagination => 1,
            IncompleteReason::PartialIndexShard => 2,
            IncompleteReason::IncompleteCorpusExtraction => 3,
            IncompleteReason::UnindexedSource => 4,
            IncompleteReason::QueryTruncated => 5,
            IncompleteReason::PolicyFailClosed => 6,
        };
        write_u8(buf, tag);
    }
    write_u64(buf, h.snapshot_lsn.get());
    write_opt_i64(buf, h.as_of_us);
    write_opt_u64(buf, h.batch_run_id);
    write_u32(buf, h.batches_completed);
    write_u32(buf, h.batches_expected);
}

struct Cursor<'a> {
    data: &'a [u8],
    pos: usize,
}

impl<'a> Cursor<'a> {
    fn new(data: &'a [u8]) -> Self {
        Self { data, pos: 0 }
    }

    fn remaining(&self) -> usize {
        self.data.len().saturating_sub(self.pos)
    }

    fn checked_cap(&self, count: usize, min_elem_bytes: usize) -> Result<usize, ContractError> {
        let min_bytes = count
            .checked_mul(min_elem_bytes)
            .ok_or(ContractError::CorruptHeader("WAL element count overflow"))?;
        if min_bytes > self.remaining() {
            return Err(ContractError::CorruptHeader("truncated WAL op payload"));
        }
        Ok(count)
    }

    fn take(&mut self, n: usize) -> Result<&'a [u8], ContractError> {
        let end = self
            .pos
            .checked_add(n)
            .ok_or(ContractError::CorruptHeader("WAL length overflow"))?;
        if end > self.data.len() {
            return Err(ContractError::CorruptHeader("truncated WAL op payload"));
        }
        let s = &self.data[self.pos..end];
        self.pos = end;
        Ok(s)
    }

    fn u8(&mut self) -> Result<u8, ContractError> {
        Ok(self.take(1)?[0])
    }

    fn u16(&mut self) -> Result<u16, ContractError> {
        let b = self.take(2)?;
        Ok(u16::from_le_bytes([b[0], b[1]]))
    }

    fn u32(&mut self) -> Result<u32, ContractError> {
        let b = self.take(4)?;
        Ok(u32::from_le_bytes([b[0], b[1], b[2], b[3]]))
    }

    fn u64(&mut self) -> Result<u64, ContractError> {
        let b = self.take(8)?;
        Ok(u64::from_le_bytes(b.try_into().unwrap()))
    }

    fn i64(&mut self) -> Result<i64, ContractError> {
        let b = self.take(8)?;
        Ok(i64::from_le_bytes(b.try_into().unwrap()))
    }

    fn string(&mut self) -> Result<String, ContractError> {
        let len = self.u32()? as usize;
        let b = self.take(len)?;
        std::str::from_utf8(b)
            .map(|s| s.to_string())
            .map_err(|_| ContractError::CorruptHeader("invalid UTF-8 in WAL payload"))
    }

    fn opt_string(&mut self) -> Result<Option<String>, ContractError> {
        match self.u8()? {
            0 => Ok(None),
            1 => Ok(Some(self.string()?)),
            _ => Err(ContractError::CorruptHeader("invalid option tag")),
        }
    }

    fn opt_i64(&mut self) -> Result<Option<i64>, ContractError> {
        match self.u8()? {
            0 => Ok(None),
            1 => Ok(Some(self.i64()?)),
            _ => Err(ContractError::CorruptHeader("invalid option tag")),
        }
    }

    fn opt_u32(&mut self) -> Result<Option<u32>, ContractError> {
        match self.u8()? {
            0 => Ok(None),
            1 => Ok(Some(self.u32()?)),
            _ => Err(ContractError::CorruptHeader("invalid option tag")),
        }
    }

    fn opt_u64(&mut self) -> Result<Option<u64>, ContractError> {
        match self.u8()? {
            0 => Ok(None),
            1 => Ok(Some(self.u64()?)),
            _ => Err(ContractError::CorruptHeader("invalid option tag")),
        }
    }

    fn hash32(&mut self) -> Result<[u8; 32], ContractError> {
        let b = self.take(32)?;
        Ok(b.try_into().unwrap())
    }

    fn packed_edge(&mut self) -> Result<PackedEdgeDelta, ContractError> {
        let b = self.take(PackedEdgeDelta::ENCODED_BYTES)?;
        let src_slot = u32::from_le_bytes([b[0], b[1], b[2], b[3]]);
        let dst_slot = u32::from_le_bytes([b[4], b[5], b[6], b[7]]);
        let kind = decode_link_kind(b[8])?;
        let op = match b[9] {
            1 => EdgeDeltaOp::Add,
            2 => EdgeDeltaOp::Remove,
            _ => return Err(ContractError::CorruptHeader("invalid EdgeDeltaOp tag")),
        };
        Ok(PackedEdgeDelta {
            src_slot,
            dst_slot,
            kind,
            op,
        })
    }

    fn completeness(&mut self) -> Result<TwoAxisCompletenessHeader, ContractError> {
        let structured_evidence_completeness = self.u8()? != 0;
        let originating_document_completeness = self.u8()? != 0;
        let n = self.u32()? as usize;
        let cap = self.checked_cap(n, 1)?;
        let mut incomplete_reasons = Vec::with_capacity(cap);
        for _ in 0..n {
            let r = match self.u8()? {
                1 => IncompleteReason::InterruptedPagination,
                2 => IncompleteReason::PartialIndexShard,
                3 => IncompleteReason::IncompleteCorpusExtraction,
                4 => IncompleteReason::UnindexedSource,
                5 => IncompleteReason::QueryTruncated,
                6 => IncompleteReason::PolicyFailClosed,
                _ => return Err(ContractError::CorruptHeader("invalid IncompleteReason")),
            };
            incomplete_reasons.push(r);
        }
        let snapshot_lsn = Lsn(self.u64()?);
        let as_of_us = self.opt_i64()?;
        let batch_run_id = self.opt_u64()?;
        let batches_completed = self.u32()?;
        let batches_expected = self.u32()?;
        Ok(TwoAxisCompletenessHeader {
            structured_evidence_completeness,
            originating_document_completeness,
            incomplete_reasons,
            snapshot_lsn,
            as_of_us,
            batch_run_id,
            batches_completed,
            batches_expected,
        })
    }
}

pub fn decode_link_kind(v: u8) -> Result<LinkKind, ContractError> {
    match v {
        1 => Ok(LinkKind::WikiLink),
        2 => Ok(LinkKind::Mention),
        3 => Ok(LinkKind::RelatesTo),
        4 => Ok(LinkKind::Supersedes),
        255 => Ok(LinkKind::Other),
        _ => Err(ContractError::CorruptHeader("invalid LinkKind tag")),
    }
}

pub fn encode_op(op: &WalOp, buf: &mut Vec<u8>) {
    match op {
        WalOp::PutPage {
            dense_slot,
            page_id,
            source_id,
            slug,
            title,
            page_type,
            body,
            acl_ref,
            is_public_world,
            member_owner_id,
            effective_date_us,
            revision,
            chunks,
            edge_deltas,
            request_id,
            payload_sha256,
        } => {
            write_u8(buf, 1);
            write_u32(buf, *dense_slot);
            write_u64(buf, *page_id);
            write_str(buf, source_id);
            write_str(buf, slug);
            write_str(buf, title);
            write_str(buf, page_type);
            write_str(buf, body);
            write_u32(buf, *acl_ref);
            write_u8(buf, u8::from(*is_public_world));
            write_opt_str(buf, member_owner_id);
            write_i64(buf, *effective_date_us);
            write_u64(buf, *revision);
            write_u32(buf, chunks.len() as u32);
            for c in chunks {
                write_u64(buf, c.chunk_id);
                write_u16(buf, c.section_id);
                write_u8(buf, c.emb_state);
                write_str(buf, &c.text);
            }
            write_u32(buf, edge_deltas.len() as u32);
            for e in edge_deltas {
                buf.extend_from_slice(&e.encode());
            }
            write_opt_str(buf, request_id);
            write_opt_str(buf, payload_sha256);
        }
        WalOp::DeletePage {
            dense_slot,
            page_id,
            deleted_at_us,
            request_id,
        } => {
            write_u8(buf, 2);
            write_u32(buf, *dense_slot);
            write_u64(buf, *page_id);
            write_i64(buf, *deleted_at_us);
            write_opt_str(buf, request_id);
        }
        WalOp::PurgePage {
            dense_slot,
            page_id,
            purged_at_us,
            request_id,
        } => {
            write_u8(buf, 3);
            write_u32(buf, *dense_slot);
            write_u64(buf, *page_id);
            write_i64(buf, *purged_at_us);
            write_opt_str(buf, request_id);
        }
        WalOp::UpdatePolicy {
            acl_ref,
            policy_json,
            is_public_world,
            affected_slots,
            new_policy_epoch,
        } => {
            write_u8(buf, 4);
            write_u32(buf, *acl_ref);
            write_str(buf, policy_json);
            write_u8(buf, u8::from(*is_public_world));
            write_u32(buf, affected_slots.len() as u32);
            for &s in affected_slots {
                write_u32(buf, s);
            }
            write_u64(buf, *new_policy_epoch);
        }
        WalOp::RevokeGrant {
            principal_id,
            revoked_rule_id,
            new_caller_grant_epoch,
            revoked_at_us,
        } => {
            write_u8(buf, 5);
            write_str(buf, principal_id);
            write_opt_str(buf, revoked_rule_id);
            write_u64(buf, *new_caller_grant_epoch);
            write_i64(buf, *revoked_at_us);
        }
        WalOp::MutateEdgesPacked { deltas, request_id } => {
            write_u8(buf, 6);
            write_u32(buf, deltas.len() as u32);
            for d in deltas {
                buf.extend_from_slice(&d.encode());
            }
            write_opt_str(buf, request_id);
        }
        WalOp::UpsertVectorChunk {
            chunk_id,
            dense_slot,
            vector_space_id,
            vector_bytes,
        } => {
            write_u8(buf, 7);
            write_u64(buf, *chunk_id);
            write_u32(buf, *dense_slot);
            write_u32(buf, *vector_space_id);
            match vector_bytes {
                None => write_u8(buf, 0),
                Some(b) => {
                    write_u8(buf, 1);
                    write_u32(buf, b.len() as u32);
                    buf.extend_from_slice(b);
                }
            }
        }
        WalOp::AssertStructuredFact { record, request_id } => {
            write_u8(buf, 8);
            write_u64(buf, record.assertion_id);
            write_str(buf, &record.source_id);
            write_opt_str(buf, &record.entity_slug);
            write_opt_str(buf, &record.source_markdown_slug);
            write_opt_u32(buf, record.origin_dense_slot);
            write_str(buf, &record.predicate_key);
            let ps = match record.predicate_state {
                PredicateState::ExplicitPositive => 1,
                PredicateState::ExplicitlyFalsified => 2,
                PredicateState::MissingEvidence => 3,
                PredicateState::Conflicting => 4,
            };
            write_u8(buf, ps);
            write_str(buf, &record.claim_text);
            buf.extend_from_slice(&record.fingerprint_v2);
            buf.extend_from_slice(&record.fingerprint_v1);
            write_opt_u64(buf, record.supersedes);
            write_i64(buf, record.recorded_at_us);
            write_opt_i64(buf, record.valid_from_us);
            write_opt_i64(buf, record.valid_until_us);
            write_str(buf, &record.provenance_doc_id);
            write_str(buf, &record.provenance_section_id);
            write_str(buf, &record.verbatim_quote);
            write_completeness(buf, &record.completeness);
            write_opt_str(buf, request_id);
        }
        WalOp::AddSupersedesEdge { edge, request_id } => {
            write_u8(buf, 9);
            write_u64(buf, edge.newer_fact_id);
            write_u64(buf, edge.older_fact_id);
            write_i64(buf, edge.recorded_at_us);
            write_opt_i64(buf, edge.valid_from_us);
            write_str(buf, &edge.reason);
            write_opt_str(buf, request_id);
        }
        WalOp::WithdrawFact {
            source_id,
            subject,
            fingerprint_v2,
            fingerprint_v1,
            legacy_prefix_16hex,
            withdrawn_at_us,
            request_id,
        } => {
            write_u8(buf, 10);
            write_str(buf, source_id);
            write_opt_str(buf, subject);
            buf.extend_from_slice(fingerprint_v2);
            buf.extend_from_slice(fingerprint_v1);
            write_opt_str(buf, legacy_prefix_16hex);
            write_i64(buf, *withdrawn_at_us);
            write_opt_str(buf, request_id);
        }
        WalOp::PurgeFact {
            source_id,
            subject,
            fingerprint_v2,
            fingerprint_v1,
            legacy_prefix_16hex,
            purged_at_us,
            request_id,
        } => {
            write_u8(buf, 11);
            write_str(buf, source_id);
            write_opt_str(buf, subject);
            buf.extend_from_slice(fingerprint_v2);
            match fingerprint_v1 {
                None => write_u8(buf, 0),
                Some(h) => {
                    write_u8(buf, 1);
                    buf.extend_from_slice(h);
                }
            }
            write_opt_str(buf, legacy_prefix_16hex);
            write_i64(buf, *purged_at_us);
            write_opt_str(buf, request_id);
        }
        WalOp::RecordCompletenessCheckpoint { source_id, header } => {
            write_u8(buf, 12);
            write_str(buf, source_id);
            write_completeness(buf, header);
        }
        WalOp::CheckpointMarker {
            view,
            applied_lsn,
            manifest_gen,
        } => {
            write_u8(buf, 13);
            let vt = match view {
                DerivedViewKind::StorageCheckpoint => 1,
                DerivedViewKind::Bm25Segments => 2,
                DerivedViewKind::CsrGraph => 3,
                DerivedViewKind::VectorIndex => 4,
                DerivedViewKind::MetadataBitmaps => 5,
            };
            write_u8(buf, vt);
            write_u64(buf, applied_lsn.get());
            write_u64(buf, *manifest_gen);
        }
        WalOp::GrantPrincipal {
            principal_id,
            acl_ref,
            new_caller_grant_epoch,
            granted_at_us,
        } => {
            write_u8(buf, 14);
            write_str(buf, principal_id);
            write_u32(buf, *acl_ref);
            write_u64(buf, *new_caller_grant_epoch);
            write_i64(buf, *granted_at_us);
        }
        WalOp::V355Mutation {
            request_id,
            payload_json,
        } => {
            write_u8(buf, 15);
            write_opt_str(buf, request_id);
            write_str(buf, payload_json);
        }
    }
}

pub fn encode_ops(ops: &[WalOp]) -> Vec<u8> {
    let mut buf = Vec::with_capacity(ops.len() * 256);
    for op in ops {
        encode_op(op, &mut buf);
    }
    buf
}

pub fn decode_ops(bytes: &[u8], op_count: usize) -> Result<Vec<WalOp>, ContractError> {
    let mut c = Cursor::new(bytes);
    let op_cap = c.checked_cap(op_count, 1)?;
    let mut out = Vec::with_capacity(op_cap);
    for _ in 0..op_count {
        let tag = c.u8()?;
        let op = match tag {
            1 => {
                let dense_slot = c.u32()?;
                let page_id = c.u64()?;
                let source_id = c.string()?;
                let slug = c.string()?;
                let title = c.string()?;
                let page_type = c.string()?;
                let body = c.string()?;
                let acl_ref = c.u32()?;
                let is_public_world = c.u8()? != 0;
                let member_owner_id = c.opt_string()?;
                let effective_date_us = c.i64()?;
                let revision = c.u64()?;
                let cn = c.u32()? as usize;
                let chunk_cap = c.checked_cap(cn, 15)?;
                let mut chunks = Vec::with_capacity(chunk_cap);
                for _ in 0..cn {
                    let chunk_id = c.u64()?;
                    let section_id = c.u16()?;
                    let emb_state = c.u8()?;
                    let text = c.string()?;
                    chunks.push(WalChunkPayload {
                        chunk_id,
                        section_id,
                        emb_state,
                        text,
                    });
                }
                let en = c.u32()? as usize;
                let edge_cap = c.checked_cap(en, PackedEdgeDelta::ENCODED_BYTES)?;
                let mut edge_deltas = Vec::with_capacity(edge_cap);
                for _ in 0..en {
                    edge_deltas.push(c.packed_edge()?);
                }
                let request_id = c.opt_string()?;
                let payload_sha256 = c.opt_string()?;
                WalOp::PutPage {
                    dense_slot,
                    page_id,
                    source_id,
                    slug,
                    title,
                    page_type,
                    body,
                    acl_ref,
                    is_public_world,
                    member_owner_id,
                    effective_date_us,
                    revision,
                    chunks,
                    edge_deltas,
                    request_id,
                    payload_sha256,
                }
            }
            2 => WalOp::DeletePage {
                dense_slot: c.u32()?,
                page_id: c.u64()?,
                deleted_at_us: c.i64()?,
                request_id: c.opt_string()?,
            },
            3 => WalOp::PurgePage {
                dense_slot: c.u32()?,
                page_id: c.u64()?,
                purged_at_us: c.i64()?,
                request_id: c.opt_string()?,
            },
            4 => {
                let acl_ref = c.u32()?;
                let policy_json = c.string()?;
                let is_public_world = c.u8()? != 0;
                let an = c.u32()? as usize;
                let aff_cap = c.checked_cap(an, 4)?;
                let mut affected_slots = Vec::with_capacity(aff_cap);
                for _ in 0..an {
                    affected_slots.push(c.u32()?);
                }
                let new_policy_epoch = c.u64()?;
                WalOp::UpdatePolicy {
                    acl_ref,
                    policy_json,
                    is_public_world,
                    affected_slots,
                    new_policy_epoch,
                }
            }
            5 => WalOp::RevokeGrant {
                principal_id: c.string()?,
                revoked_rule_id: c.opt_string()?,
                new_caller_grant_epoch: c.u64()?,
                revoked_at_us: c.i64()?,
            },
            6 => {
                let n = c.u32()? as usize;
                let dcap = c.checked_cap(n, PackedEdgeDelta::ENCODED_BYTES)?;
                let mut deltas = Vec::with_capacity(dcap);
                for _ in 0..n {
                    deltas.push(c.packed_edge()?);
                }
                WalOp::MutateEdgesPacked {
                    deltas,
                    request_id: c.opt_string()?,
                }
            }
            7 => {
                let chunk_id = c.u64()?;
                let dense_slot = c.u32()?;
                let vector_space_id = c.u32()?;
                let vector_bytes = match c.u8()? {
                    0 => None,
                    1 => {
                        let len = c.u32()? as usize;
                        Some(c.take(len)?.to_vec())
                    }
                    _ => return Err(ContractError::CorruptHeader("invalid vector option tag")),
                };
                WalOp::UpsertVectorChunk {
                    chunk_id,
                    dense_slot,
                    vector_space_id,
                    vector_bytes,
                }
            }
            8 => {
                let assertion_id = c.u64()?;
                let source_id = c.string()?;
                let entity_slug = c.opt_string()?;
                let source_markdown_slug = c.opt_string()?;
                let origin_dense_slot = c.opt_u32()?;
                let predicate_key = c.string()?;
                let predicate_state = match c.u8()? {
                    1 => PredicateState::ExplicitPositive,
                    2 => PredicateState::ExplicitlyFalsified,
                    3 => PredicateState::MissingEvidence,
                    4 => PredicateState::Conflicting,
                    _ => return Err(ContractError::CorruptHeader("invalid PredicateState")),
                };
                let claim_text = c.string()?;
                let fingerprint_v2 = c.hash32()?;
                let fingerprint_v1 = c.hash32()?;
                let supersedes = c.opt_u64()?;
                let recorded_at_us = c.i64()?;
                let valid_from_us = c.opt_i64()?;
                let valid_until_us = c.opt_i64()?;
                let provenance_doc_id = c.string()?;
                let provenance_section_id = c.string()?;
                let verbatim_quote = c.string()?;
                let completeness = c.completeness()?;
                let request_id = c.opt_string()?;
                WalOp::AssertStructuredFact {
                    record: StructuredAssertionRecord {
                        assertion_id,
                        source_id,
                        entity_slug,
                        source_markdown_slug,
                        origin_dense_slot,
                        predicate_key,
                        predicate_state,
                        claim_text,
                        fingerprint_v2,
                        fingerprint_v1,
                        supersedes,
                        recorded_at_us,
                        valid_from_us,
                        valid_until_us,
                        provenance_doc_id,
                        provenance_section_id,
                        verbatim_quote,
                        completeness,
                    },
                    request_id,
                }
            }
            9 => WalOp::AddSupersedesEdge {
                edge: SupersedesEdgeOp {
                    newer_fact_id: c.u64()?,
                    older_fact_id: c.u64()?,
                    recorded_at_us: c.i64()?,
                    valid_from_us: c.opt_i64()?,
                    reason: c.string()?,
                },
                request_id: c.opt_string()?,
            },
            10 => WalOp::WithdrawFact {
                source_id: c.string()?,
                subject: c.opt_string()?,
                fingerprint_v2: c.hash32()?,
                fingerprint_v1: c.hash32()?,
                legacy_prefix_16hex: c.opt_string()?,
                withdrawn_at_us: c.i64()?,
                request_id: c.opt_string()?,
            },
            11 => {
                let source_id = c.string()?;
                let subject = c.opt_string()?;
                let fingerprint_v2 = c.hash32()?;
                let fingerprint_v1 = match c.u8()? {
                    0 => None,
                    1 => Some(c.hash32()?),
                    _ => return Err(ContractError::CorruptHeader("invalid opt_hash32 tag")),
                };
                let legacy_prefix_16hex = c.opt_string()?;
                let purged_at_us = c.i64()?;
                let request_id = c.opt_string()?;
                WalOp::PurgeFact {
                    source_id,
                    subject,
                    fingerprint_v2,
                    fingerprint_v1,
                    legacy_prefix_16hex,
                    purged_at_us,
                    request_id,
                }
            }
            12 => WalOp::RecordCompletenessCheckpoint {
                source_id: c.string()?,
                header: c.completeness()?,
            },
            13 => {
                let view = match c.u8()? {
                    1 => DerivedViewKind::StorageCheckpoint,
                    2 => DerivedViewKind::Bm25Segments,
                    3 => DerivedViewKind::CsrGraph,
                    4 => DerivedViewKind::VectorIndex,
                    5 => DerivedViewKind::MetadataBitmaps,
                    _ => return Err(ContractError::CorruptHeader("invalid DerivedViewKind")),
                };
                WalOp::CheckpointMarker {
                    view,
                    applied_lsn: Lsn(c.u64()?),
                    manifest_gen: c.u64()?,
                }
            }
            14 => WalOp::GrantPrincipal {
                principal_id: c.string()?,
                acl_ref: c.u32()?,
                new_caller_grant_epoch: c.u64()?,
                granted_at_us: c.i64()?,
            },
            15 => WalOp::V355Mutation {
                request_id: c.opt_string()?,
                payload_json: c.string()?,
            },
            _ => return Err(ContractError::CorruptHeader("unknown WalOp tag")),
        };
        out.push(op);
    }
    if c.pos != bytes.len() {
        return Err(ContractError::CorruptHeader(
            "trailing bytes in WAL batch payload",
        ));
    }
    Ok(out)
}
