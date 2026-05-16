defmodule GBrainWeb.Marketing.AbilityController do
  @moduledoc """
  Public ability page — `/abilities/:id`. SEO surface + the place
  prospects land when they click a card from the home gallery. Each
  page has the rich marketing prose from `priv/abilities/<cat>/<id>/ability.md`
  plus a sign-in CTA. No per-ability checkout — sign-in routes through
  the shared onboarding.
  """

  use GBrainWeb, :controller

  alias GBrain.{Abilities, Plans}

  def show(conn, %{"id" => id}) do
    case Abilities.get(id) do
      nil ->
        conn
        |> put_flash(:error, "Not found.")
        |> redirect(to: ~p"/")

      ability ->
        render(conn, :show,
          ability: ability,
          category: Abilities.category(ability.category_id),
          lowest_plan: Plans.default(),
          page_title: ability.title
        )
    end
  end
end
