defmodule GBrainWeb.Marketing.HomeHTML do
  use GBrainWeb, :html

  embed_templates "home_html/*"

  def harness_title(%{ability: ability}) when is_binary(ability) do
    case GBrain.Abilities.get(ability) do
      %{title: title} -> title
      _ -> "Your harness"
    end
  end

  def harness_title(_), do: "Your harness"
end
