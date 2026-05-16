defmodule GBrainWeb.Marketing.HomeHTML do
  use GBrainWeb, :html

  embed_templates "home_html/*"

  def harness_title(%{ability: ability}) when is_binary(ability) do
    case GBrain.Abilities.get(ability) do
      %{title: title} -> title
      _ -> "Your agent"
    end
  end

  def harness_title(_), do: "Your agent"

  # Roman numerals for plate-book typography on the abilities gallery.
  # We have four categories; this covers the first dozen comfortably,
  # falls back to the integer otherwise.
  @roman ~w(I II III IV V VI VII VIII IX X XI XII)
  def roman(n) when is_integer(n) and n >= 1 do
    Enum.at(@roman, n - 1, Integer.to_string(n))
  end

  def roman(_), do: ""
end
