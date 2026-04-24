defmodule GStackWeb.HomeController do
  @moduledoc """
  The public landing page. A plain controller — no LiveView, no websocket,
  no realtime state. This is a content page: hero + ability gallery.
  """

  use GStackWeb, :controller

  alias GStack.{Abilities, Accounts, Tenants}

  def index(conn, _params) do
    user_id = get_session(conn, :user_id)
    current_user = user_id && Accounts.get_user(user_id)
    tenants = if current_user, do: Tenants.get_by_user(current_user.id), else: []

    case tenants do
      [tenant] ->
        redirect(conn, to: ~p"/brain/#{tenant.slug}")

      [_ | _] = many ->
        render(conn, :picker,
          tenants: many,
          current_user: current_user,
          page_title: "Your brains"
        )

      [] ->
        render(conn, :index,
          ability_groups: Abilities.team_by_category(),
          has_brain?: conn.assigns[:current_tenant] != nil,
          current_user: current_user,
          page_title: "gbrain"
        )
    end
  end
end
