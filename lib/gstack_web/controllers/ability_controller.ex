defmodule GStackWeb.AbilityController do
  @moduledoc """
  The public ability page — an SEO surface and a "try this" landing.
  A plain controller since the page is 99% read-only content. Installing
  an ability (only available when a user has a brain with the right
  channels) is a separate POST action.
  """

  use GStackWeb, :controller

  alias GStack.{Channels, Abilities}

  def show(conn, %{"id" => id}) do
    case Abilities.get(id) do
      nil ->
        to = if conn.assigns[:current_tenant], do: ~p"/brain", else: ~p"/"

        conn
        |> put_flash(:error, "Not found.")
        |> redirect(to: to)

      ability ->
        tenant = conn.assigns[:current_tenant]
        connected = (tenant && tenant.connected_channels) || %{}
        missing_ids = Abilities.missing_channels(ability, connected)

        render(conn, :show,
          ability: ability,
          has_brain?: tenant != nil,
          ready?: missing_ids == [],
          required: Enum.map(ability.required_channels, &Channels.get/1) |> Enum.reject(&is_nil/1),
          missing_channels: Enum.map(missing_ids, &Channels.get/1) |> Enum.reject(&is_nil/1),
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
        |> put_flash(:info, "We'll let you know the moment your brain learns its first thing.")
        |> redirect(to: ~p"/brain")
    end
  end
end
