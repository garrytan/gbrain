defmodule GStackWeb.HomeController do
  @moduledoc """
  The public landing page. A plain controller — no LiveView, no websocket,
  no realtime state. This is a content page: hero + ability gallery.
  """

  use GStackWeb, :controller

  alias GStack.{Abilities, Accounts}

  def index(conn, _params) do
    user_id = get_session(conn, :user_id)
    current_user = user_id && Accounts.get_user(user_id)

    render(conn, :index,
      abilities: Abilities.all(),
      has_brain?: conn.assigns[:current_tenant] != nil,
      current_user: current_user,
      page_title: "gbrain"
    )
  end
end
