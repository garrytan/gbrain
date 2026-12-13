
## Named losses of engine-swap failback

Failback (`gbrain engine swap --to <old engine>` after a succeeded swap) copies the Rust store back to the old primary. What it does not carry is named here, so it is not mistaken for a bug.

- **No origin marker for a page purged on Rust.** When a page is absent on the Rust engine (purged there), failback deletes it on the old primary under the write fence, as `migrate-engine` copies do. It writes no origin marker for that delete, and it leaves the old primary's `op_checkpoints` as they were at the swap (failback carries only the tables `FAILBACK_CARRIED` names). On a managed brain, the origin marker of the Rust purge is therefore not carried back.
