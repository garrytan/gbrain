defmodule GStackWeb.LiveHelpers do
  @moduledoc """
  `on_mount` hooks for LiveViews in the public scope.
  """

  import Phoenix.Component

  alias GStack.Accounts

  @doc """
  Reads the session and assigns:
    * `:current_user` — the logged-in user (from user_id in session)
  """
  def on_mount(:assign_current_user, _params, session, socket) do
    user_id = session["user_id"]
    user = user_id && Accounts.get_user(user_id)

    {:cont, assign(socket, :current_user, user)}
  end
end
