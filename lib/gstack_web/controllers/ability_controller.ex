defmodule GStackWeb.AbilityController do
  @moduledoc """
  The public ability page — an SEO surface and a "try this" landing.
  A plain controller since the page is 99% read-only content.

  V1 scope: page rendering only. The "install ability" interaction is
  Phase 2+ when we have brain creation wired up.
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

  def install(conn, %{"id" => id}) do
    case Abilities.get(id) do
      nil ->
        conn
        |> put_flash(:error, "Not found.")
        |> redirect(to: ~p"/")

      _ability ->
        conn
        |> put_flash(:info, "Brain creation is not yet wired up — coming next.")
        |> redirect(to: ~p"/")
    end
  end
end
