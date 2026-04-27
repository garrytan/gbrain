defmodule GBrainWeb.Marketing.HomeHTML do
  use GBrainWeb, :html

  embed_templates "home_html/*"

  def brain_title(%{ability: ability}) when is_binary(ability) do
    case GBrain.Abilities.get(ability) do
      %{title: title} -> title
      _ -> "Your brain"
    end
  end

  def brain_title(_), do: "Your brain"
end
