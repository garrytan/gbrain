defmodule GBrainWeb.LiveHelpers do
  @moduledoc """
  `on_mount` hooks for LiveViews in the public scope.
  """

  import Phoenix.Component

  alias GBrain.Orgs
  alias GBrainWeb.Auth.SessionCookie

  @doc """
  Reads the device session cookie and assigns:

    * `:current_user` — the logged-in user (resolved from the active
      session id in the device cookie via `SessionCookie.user_from_socket_session/1`).
    * `:current_org` — the user's active workspace. Resolution order
      mirrors `GBrainWeb.Plugs.CurrentOrg`: session `:active_org_id` if
      the user is still a member, else first org alphabetically.
    * `:current_membership` — `%{org:, role:}` for the current org, or
      `nil`.
    * `:other_memberships` — the remaining memberships (alphabetical),
      so the workspace switcher in the layout can list them without a
      second query.
  """
  def on_mount(:assign_current_user, _params, session, socket) do
    user = SessionCookie.user_from_socket_session(session)

    {current_org, current_membership, other_memberships} = resolve(user, session["active_org_id"])

    {:cont,
     socket
     |> assign(:current_user, user)
     |> assign(:current_org, current_org)
     |> assign(:current_membership, current_membership)
     |> assign(:other_memberships, other_memberships)}
  end

  defp resolve(nil, _), do: {nil, nil, []}

  defp resolve(user, active_id) do
    memberships = Orgs.list_for_user(user)

    current =
      case active_id && Enum.find(memberships, fn m -> m.org.id == coerce_id(active_id) end) do
        nil -> List.first(memberships)
        m -> m
      end

    case current do
      nil ->
        {nil, nil, []}

      %{org: org} ->
        others = Enum.reject(memberships, fn m -> m.org.id == org.id end)
        {org, current, others}
    end
  end

  defp coerce_id(id) when is_integer(id), do: id

  defp coerce_id(id) when is_binary(id) do
    case Integer.parse(id) do
      {int, ""} -> int
      _ -> nil
    end
  end

  defp coerce_id(_), do: nil
end
