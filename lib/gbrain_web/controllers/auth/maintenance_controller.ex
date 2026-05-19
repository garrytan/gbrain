defmodule GBrainWeb.Auth.MaintenanceController do
  @moduledoc """
  Renders the maintenance screen for the `:maintenance` gate. Reached
  two ways:

    * direct `GET /maintenance` — bookmarkable, for status-page links.
    * the gate plug (`GBrainWeb.Gates.Maintenance`) redirecting any
      non-admin request through `:gated`.

  Intentionally a static screen — no JS, no form, no nav. The whole
  point of the gate is "site's offline, come back later."
  """

  use GBrainWeb, :controller

  def show(conn, _params) do
    conn
    |> put_layout(false)
    |> put_status(:service_unavailable)
    |> render(:show)
  end
end
