defmodule GBrainWeb.Workspace.OrgSwitchController do
  @moduledoc """
  POST /workspace/switch — set the active workspace (org).

  Reads `org_id` from the form body, verifies the current user is
  still a member, writes `:active_org_id` to the session, and
  redirects to that workspace's dashboard. Non-members are silently
  bounced to `/workspace/` — we don't tell them whether the org
  exists or not.

  CSRF protection comes from the `:browser` pipeline; the switcher
  form in the workspace header embeds the standard CSRF token.

  Distinct from `SwitchController` which switches *which user the
  device is signed in as* (the level above org). This one switches
  *which org the current user is looking at*.
  """

  use GBrainWeb, :controller

  alias GBrain.Orgs

  def create(conn, %{"org_id" => org_id}) do
    user = conn.assigns.current_user

    case Orgs.get_membership(user, org_id) do
      %{org: org} ->
        conn
        |> put_session(:active_org_id, org.id)
        |> redirect(to: ~p"/workspace/orgs/#{org.id}")

      nil ->
        redirect(conn, to: ~p"/workspace/")
    end
  end

  def create(conn, _params), do: redirect(conn, to: ~p"/workspace/")
end
