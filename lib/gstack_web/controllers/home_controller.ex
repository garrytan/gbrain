defmodule GStackWeb.HomeController do
  @moduledoc """
  The public landing page. A plain controller — no LiveView, no websocket,
  no realtime state. This is a content page: hero + ability gallery.
  """

  use GStackWeb, :controller

  alias GStack.Abilities

  def index(conn, _params) do
    render(conn, :index,
      abilities: Abilities.all(),
      has_brain?: conn.assigns[:current_tenant] != nil,
      page_title: "gbrain"
    )
  end
end
