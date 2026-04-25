defmodule GStackWeb.Marketing.AbilityController do
  @moduledoc """
  The public ability page — an SEO surface and the entry point to
  spinning up a brain. Clicking the CTA on this page kicks off the
  one-shot path: sign in (if needed) → checkout → provisioned brain.
  """

  use GStackWeb, :controller

  alias GStack.{Channels, Abilities}

  def show(conn, %{"id" => id}) do
    case Abilities.get(id) do
      nil ->
        conn
        |> put_flash(:error, "Not found.")
        |> redirect(to: ~p"/")

      ability ->
        render(conn, :show,
          ability: ability,
          required:
            Enum.map(ability.required_channels, &Channels.get/1) |> Enum.reject(&is_nil/1),
          page_title: ability.title
        )
    end
  end
end
