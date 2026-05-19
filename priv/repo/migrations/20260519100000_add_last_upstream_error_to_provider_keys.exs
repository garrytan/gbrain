defmodule GBrain.Repo.Migrations.AddLastUpstreamErrorToProviderKeys do
  @moduledoc """
  Two new columns on `anthropic_keys` and `openai_keys` so the inference
  proxy can stamp the last 4xx response the provider returned for that
  customer key. Surfaced on the workspace BYOK settings page.

  Without this, a customer whose Anthropic balance hits zero just sees
  generic "Couldn't reach this brain right now" in the chat UI — the
  actual provider message ("Your credit balance is too low") gets
  dropped on the floor by the proxy. These columns are the cheapest
  way to forward that detail to the operator who can fix it.

  `last_upstream_error_msg` is `:text` rather than `:string` since
  provider messages can run long; the application truncates to ~300
  chars before writing.
  """
  use Ecto.Migration

  def change do
    for table <- [:anthropic_keys, :openai_keys] do
      alter table(table) do
        add :last_upstream_error_at, :utc_datetime_usec
        add :last_upstream_error_msg, :text
      end
    end
  end
end
