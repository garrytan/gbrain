defmodule GBrainWeb.Plugs.FetchCurrentUser do
  @moduledoc """
  Loads the signed-in user (if any) from the session and assigns it as
  `:current_user`. Plain `nil` when no one is signed in. Templates and
  controllers can read `assigns[:current_user]` instead of dipping into
  the session directly.

  LiveViews get the same value via `LiveHelpers.on_mount/4`.
  """

  import Plug.Conn

  alias GBrain.Accounts

  def init(opts), do: opts

  def call(conn, _opts) do
    user_id = get_session(conn, :user_id)
    user = user_id && Accounts.get_user(user_id)
    assign(conn, :current_user, user)
  end
end
