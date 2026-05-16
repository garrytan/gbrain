defmodule GBrainWeb.Billing.CheckoutHTML do
  @moduledoc """
  Templates for the brain-tier picker. Compiles in every env so the
  module reference resolves; the routes that use it live under
  `/checkout/*`.
  """
  use GBrainWeb, :html

  embed_templates "checkout_html/*"

  @doc """
  Render `$N,XXX/mo` from a plan's `price_cents`. Whole dollars only
  (no cents — every launch tier is a round number of dollars).
  """
  def price_display(price_cents) when is_integer(price_cents) do
    dollars = div(price_cents, 100)
    formatted = dollars |> Integer.to_string() |> add_thousands_separators()
    "$#{formatted}/mo"
  end

  defp add_thousands_separators(int_str) do
    int_str
    |> String.reverse()
    |> String.graphemes()
    |> Enum.chunk_every(3)
    |> Enum.map_join(",", &Enum.join/1)
    |> String.reverse()
  end
end
