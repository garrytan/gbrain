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

  Distinct from `OrgSwitchController` which switches *which org the
  current user is looking at* (the active workspace). This one switches
  *which user the device is signed in as* — the level above org.
  """

  use GBrainWeb, :controller

  alias GBrainWeb.Auth.SessionCookie

  def create(conn, %{"session_id" => session_id} = params) do
    conn
    |> SessionCookie.set_active(session_id)
    |> redirect(to: safe_redirect_target(params))
  end

  def create(conn, _params) do
    redirect(conn, to: ~p"/workspace/account")
  end

  # Honor a `next` query/form param so callers can land the user
  # back where they came from — e.g. the 404 page's "switch to my
  # other account" affordance puts the originating URL here so the
  # user lands on that URL with the new active session instead of
  # falling back to home.
  #
  # `next` must be a local path. Anything that smells like an
  # external URL (scheme, double-slash, missing leading slash) is
  # ignored — we don't want to be an open-redirect oracle for
  # phishing. `/` is the post-switch default if `next` is missing
  # or rejected.
  defp safe_redirect_target(%{"next" => next}) when is_binary(next) do
    if local_path?(next), do: next, else: "/"
  end

  defp safe_redirect_target(_), do: "/"

  defp local_path?("/" <> rest) do
    not String.starts_with?(rest, "/") and not String.contains?(rest, ":")
  end

  defp local_path?(_), do: false
end
