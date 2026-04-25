defmodule GStackWeb.Marketing.HomeHTML do
  use GStackWeb, :html

  embed_templates "home_html/*"

  def brain_title(%{ability: ability}) when is_binary(ability) do
    case GStack.Abilities.get(ability) do
      %{title: title} -> title
      _ -> "Your brain"
    end
  end

  def brain_title(_), do: "Your brain"
end
