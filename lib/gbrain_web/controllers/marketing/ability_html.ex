defmodule GBrainWeb.Marketing.AbilityHTML do
  use GBrainWeb, :html

  embed_templates "ability_html/*"

  # Same plate-numbering helper the home page uses. Kept duplicated
  # rather than extracted because that's a fourth-reuse decision, not
  # a second-reuse one.
  @roman ~w(I II III IV V VI VII VIII IX X XI XII)
  def roman(n) when is_integer(n) and n >= 1 do
    Enum.at(@roman, n - 1, Integer.to_string(n))
  end

  def roman(_), do: ""
end
