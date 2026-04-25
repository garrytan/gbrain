defmodule GStackWeb.Marketing.HomeController do
  @moduledoc """
  The public landing page. Always renders the landing — anonymous and
  signed-in users alike. The signed-in user can navigate to their app
  via the header link. The homepage itself stays the homepage.
  """

  use GStackWeb, :controller

  alias GStack.Abilities

  def index(conn, _params) do
    render(conn, :index,
      ability_groups: Abilities.team_by_category(),
      current_user: conn.assigns[:current_user],
      page_title: "gbrain"
    )
  end
end
