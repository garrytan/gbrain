defmodule GBrain.Repo.Migrations.ContractInferenceKeys do
  use Ecto.Migration

  # Contract migration for the inference_keys refactor — second of two.
  # See docs/plans/inference-keys.md.
  #
  # Run in the same PR as the expand migration, sequentially. Between
  # the two, a brief window exists where new code on one node + old
  # code on another node disagree on the source of truth — Fly rolls
  # the deploy in batches, so the window is measured in seconds. The
  # contract step is non-destructive of in-flight requests because:
  #
  #   * customers.inference_* is read by nothing in new code.
  #   * harnesses.inference_token_* is renamed to proxy_token_*, but
  #     the new code already moved to the new names. Old code still
  #     running on a not-yet-recycled VM will 500 on those fields for
  #     the few seconds between migration and that VM being shot.
  #     Acceptable at current scale.

  def up do
    # Drop BYOK columns from customers — superseded by inference_keys.
    alter table(:customers) do
      remove :inference_provider
      remove :inference_key_enc
      remove :inference_key_hint
      remove :inference_key_added_at
    end

    # Rename proxy-token columns on harnesses. These hold the gbi_h_*
    # token the *tenant runtime* presents to the inference proxy — not
    # an upstream provider credential. The old name conflated the two.
    rename table(:harnesses), :inference_token_hash, to: :proxy_token_hash
    rename table(:harnesses), :inference_token_enc, to: :proxy_token_enc

    rename table(:harnesses),
           :previous_inference_token_hash,
           to: :previous_proxy_token_hash

    rename table(:harnesses),
           :previous_inference_token_expires_at,
           to: :previous_proxy_token_expires_at
  end

  def down do
    raise Ecto.MigrationError,
      message:
        "irreversible: customers.inference_* columns dropped after data " <>
          "migrated to inference_keys. To revert, restore from snapshot."
  end
end
