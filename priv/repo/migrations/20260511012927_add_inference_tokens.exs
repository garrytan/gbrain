defmodule GBrain.Repo.Migrations.AddInferenceTokens do
  @moduledoc """
  Per-consumer inference tokens — one for each Memory (brain) and each
  Harness. Issued at provision time, presented by the runtime VM on
  every call to `/inference/*`, looked up by sha256 of the bearer
  string (so the plaintext never lives in our DB).

  `previous_inference_token_hash` + `previous_inference_token_expires_at`
  give us a 60-second grace window during rotation: the old hash stays
  valid until the new one has propagated to the VM via env refresh on
  next restart.
  """
  use Ecto.Migration

  def change do
    for table <- [:memories, :harnesses] do
      alter table(table) do
        add :inference_token_hash, :binary
        add :inference_token_enc, :binary
        add :previous_inference_token_hash, :binary
        add :previous_inference_token_expires_at, :utc_datetime_usec
      end

      create unique_index(table, [:inference_token_hash],
               where: "inference_token_hash IS NOT NULL"
             )

      create index(table, [:previous_inference_token_hash],
               where: "previous_inference_token_hash IS NOT NULL"
             )
    end
  end
end
