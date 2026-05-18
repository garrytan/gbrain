defmodule GBrainWeb.Marketing.RedirectController do
  @moduledoc """
  Lightweight 301s for marketing URLs that moved. Lives in the
  marketing scope so the redirect itself is publicly accessible —
  gating happens at the destination.
  """
  use GBrainWeb, :controller

  def workshop(conn, _params) do
    conn
    |> put_status(:moved_permanently)
    |> redirect(to: ~p"/branding/plates/new")
  end
end
