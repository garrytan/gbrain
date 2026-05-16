defmodule GBrain.Repo.Migrations.AddByokToHarnessEntitlements do
  @moduledoc """
  Marks a harness's inference as bring-your-own-key. The inference
  proxy (when the BYOK plumbing lands) should read this flag and,
  if true, use the customer's stored Anthropic/OpenAI key instead
  of the mothership's shared key — so the customer's spend doesn't
  count toward our threshold breaker.

  Default false: existing paid harnesses use the shared key as
  before.
  """
  use Ecto.Migration

  def change do
    alter table(:harness_entitlements) do
      add :byok, :boolean, null: false, default: false
    end
  end
end
