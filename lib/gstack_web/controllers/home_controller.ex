defmodule GStackWeb.HomeController do
  @moduledoc """
  The public landing page. A plain controller — no LiveView, no websocket,
  no realtime state. This is a content page: hero + ability gallery.

  Signed-in users land here briefly and get redirected to their org
  dashboard. If they don't have an org yet (first sign-in, or removed
  from their last one), one is auto-created from whatever profile info
  we have. Anonymous visitors see the marketing landing.
  """

  use GStackWeb, :controller

  alias GStack.{Abilities, Accounts, Orgs}

  def index(conn, _params) do
    user_id = get_session(conn, :user_id)
    current_user = user_id && Accounts.get_user(user_id)

    case current_user do
      nil ->
        landing(conn, nil)

      user ->
        case Orgs.ensure_default_for(user) do
          {:ok, org} -> redirect(conn, to: ~p"/orgs/#{org.slug}")
          {:error, _} -> landing(conn, user)
        end
    end
  end

  defp landing(conn, current_user) do
    render(conn, :index,
      ability_groups: Abilities.team_by_category(),
      current_user: current_user,
      page_title: "gbrain"
    )
  end
end
