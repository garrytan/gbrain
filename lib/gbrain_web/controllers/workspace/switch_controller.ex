defmodule GBrainWeb.Workspace.SwitchController do
  @moduledoc """
  POST /workspace/account/switch — change the active signed-in user on
  this device.

  The device cookie's `:sessions` list carries every user signed in on
  this browser. This action just re-points `:session` (the active id)
  to a different entry in that list. No OAuth round-trip, no extra DB
  hit beyond `SessionCookie.set_active/2`'s revoked-row check.

  Validates that the requested `session_id` is one the cookie already
  knows about. A stranger can't stuff a foreign session id into the
  POST body — the helper silently no-ops when the id isn't in the
  cookie's list, and the cookie is encrypted so they can't forge one.
  """

  use GBrainWeb, :controller

  alias GBrainWeb.Auth.SessionCookie

  def create(conn, %{"session_id" => session_id}) do
    conn
    |> SessionCookie.set_active(session_id)
    |> redirect(to: ~p"/")
  end

  def create(conn, _params) do
    redirect(conn, to: ~p"/workspace/account")
  end
end
