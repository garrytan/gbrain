defmodule GBrain.Repo.Migrations.AddInferenceKeyToCustomers do
  use Ecto.Migration

  # BYOK lives on `customers`: per-user inference-provider credentials
  # used by the inference proxy to substitute the customer's own key
  # for the platform's. See docs/plans/byok.md for the full picture.
  #
  # Naming is intentional: the columns describe a customer-provided
  # inference-provider credential, not the marketing surface ("BYOK").
  def change do
    alter table(:customers) do
      # Which provider the key is for. nil = customer hasn't pasted a
      # key. Constrained at the application layer to the providers
      # registered in `GBrain.Inference.Providers.@providers` so we
      # don't need a check constraint that diverges on drift.
      add :inference_provider, :string

      # Cloak AES-GCM, same pattern as Harness.inference_token_enc.
      # Plaintext key (sk-ant-..., sk-proj-...) is decrypted at the
      # exact moment the proxy needs it and never logged.
      add :inference_key_enc, :binary

      # Last 4 chars of the plaintext key, kept in cleartext for UI
      # display ("…tNxU"). Useful for "did I rotate?" recognition.
      add :inference_key_hint, :string

      # When the current key was added (or last replaced). For UX +
      # debugging "is this old?" questions.
      add :inference_key_added_at, :utc_datetime_usec
    end
  end
end
