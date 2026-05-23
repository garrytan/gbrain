defmodule GBrainWeb.Plugs.CurrentOrg do
  @moduledoc """
  Resolves the user's active workspace (org) and assigns `:current_org`.
  Runs after `FetchCurrentUser` in the `:browser` pipeline.

  Resolution order:

    1. Session `:active_org_id` (set by `POST /workspace/switch`). The
       user's membership in that org is re-verified each request — if
       they were removed, or the org was deleted, the stale value is
       dropped and we fall through.
    2. First org alphabetically (`Orgs.list_for_user/1`). Same behavior
       as the V0 plug for users who haven't used the switcher yet.

  No URL trust at this layer. Direct navigation to `/workspace/orgs/:X`
  renders X's content via path params, but doesn't update the session —
  the switcher button is the canonical way to persist a workspace
  choice.
  """

  import Plug.Conn

  alias GBrain.Orgs

  def init(opts), do: opts

  def call(conn, _opts) do
    {org, conn} = resolve(conn, conn.assigns[:current_user])
    assign(conn, :current_org, org)
  end

  # No user → no org.
  defp resolve(conn, nil), do: {nil, conn}

  defp resolve(conn, user) do
    case get_session(conn, :active_org_id) do
      nil ->
        {fallback(user), conn}

      active_id ->
        case Orgs.get_membership(user, active_id) do
          %{org: org} -> {org, conn}
          nil -> {fallback(user), delete_session(conn, :active_org_id)}
        end
    end
  end

  defp fallback(user) do
    case Orgs.list_for_user(user) do
      [%{org: org} | _] -> org
      _ -> nil
    end
  end
end
