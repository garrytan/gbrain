defmodule GBrainWeb.Marketing.AbilityController do
  @moduledoc """
  The public ability page — an SEO surface and the entry point to
  spinning up a harness. Clicking the CTA on this page kicks off the
  one-shot path: sign in (if needed) → checkout → provisioned harness.
  """

  use GBrainWeb, :controller

  alias GBrain.Abilities

  def show(conn, %{"id" => id}) do
    case Abilities.get(id) do
      nil ->
        conn
        |> put_flash(:error, "Not found.")
        |> redirect(to: ~p"/")

      ability ->
        render(conn, :show, ability: ability, page_title: ability.title)
    end
  end
end
