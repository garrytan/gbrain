defmodule GStackWeb.HomeController do
  @moduledoc """
  The public landing page. A plain controller — no LiveView, no websocket,
  no realtime state. This is a content page: hero + ability gallery.

  Signed-in users with at least one org are redirected to their org
  dashboard (the first one alphabetically for now). Signed-in users
  with no org are redirected to /orgs/new. Anonymous visitors see the
  marketing landing.
  """

  use GStackWeb, :controller

  alias GStack.{Abilities, Accounts, Orgs}

  def index(conn, _params) do
    user_id = get_session(conn, :user_id)
    current_user = user_id && Accounts.get_user(user_id)

    case current_user && Orgs.list_for_user(current_user) do
      [%{org: org} | _] ->
        redirect(conn, to: ~p"/orgs/#{org.slug}")

      [] ->
        redirect(conn, to: ~p"/orgs/new")

      _ ->
        landing(conn, current_user)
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
