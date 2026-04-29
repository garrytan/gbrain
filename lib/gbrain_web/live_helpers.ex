defmodule GBrainWeb.LiveHelpers do
  @moduledoc """
  `on_mount` hooks for LiveViews in the public scope.
  """

  import Phoenix.Component

  alias GBrain.{Accounts, Orgs}

  @doc """
  Reads the session and assigns:
    * `:current_user` — the logged-in user (from user_id in session)
    * `:current_org` — the user's first org (mirrors `Plugs.CurrentOrg`
      for the controller pipeline) so LV layouts can link to it without
      every LV having to load it
  """
  def on_mount(:assign_current_user, _params, session, socket) do
    user_id = session["user_id"]
    user = user_id && Accounts.get_user(user_id)

    org =
      case user do
        %Accounts.User{} ->
          case Orgs.list_for_user(user) do
            [%{org: org} | _] -> org
            _ -> nil
          end

        _ ->
          nil
      end

    {:cont,
     socket
     |> assign(:current_user, user)
     |> assign(:current_org, org)}
  end
end
