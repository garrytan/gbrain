defmodule GStackWeb.HomeController do
  @moduledoc """
  The public landing page. Always renders the landing — anonymous and
  signed-in users alike. Signed-in users with an org can see their
  current orgs in the header (or the brain provisioning UI elsewhere);
  the homepage itself stays the homepage.
  """

  use GStackWeb, :controller

  alias GStack.{Abilities, Orgs}

  def index(conn, _params) do
    user = conn.assigns[:current_user]

    orgs = if user, do: Orgs.list_for_user(user), else: []

    render(conn, :index,
      ability_groups: Abilities.team_by_category(),
      current_user: user,
      orgs: orgs,
      page_title: "gbrain"
    )
  end
end
