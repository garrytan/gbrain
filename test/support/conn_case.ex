defmodule GBrainWeb.ConnCase do
  @moduledoc """
  This module defines the test case to be used by
  tests that require setting up a connection.

  Such tests rely on `Phoenix.ConnTest` and also
  import other functionality to make it easier
  to build common data structures and query the data layer.

  Finally, if the test case interacts with the database,
  we enable the SQL sandbox, so changes done to the database
  are reverted at the end of every test. If you are using
  PostgreSQL, you can even run database tests asynchronously
  by setting `use GBrainWeb.ConnCase, async: true`, although
  this option is not recommended for other databases.
  """

  use ExUnit.CaseTemplate
  use Boundary, top_level?: true, check: [in: false, out: false]

  using do
    quote do
      # The default endpoint for testing
      @endpoint GBrainWeb.Endpoint

      use GBrainWeb, :verified_routes

      # Import conveniences for testing with connections
      import Plug.Conn
      import Phoenix.ConnTest
      import GBrainWeb.ConnCase
    end
  end

  setup tags do
    GBrain.DataCase.setup_sandbox(tags)
    {:ok, conn: Phoenix.ConnTest.build_conn()}
  end

  @doc """
  Sign in a user on `conn` the same way the production sign-in path
  does: create a `sessions` row, append its id to the cookie's
  `:sessions` list, and set it as the active `:session`.

  Use this in tests instead of `put_session(:user_id, user.id)` — the
  app no longer reads `:user_id`. See `docs/identity-model.md`.

  Accepts either a `%Plug.Conn{}` (from the `conn` fixture) or a map
  shape compatible with `Plug.Test.init_test_session/2`.
  """
  @spec sign_in(Plug.Conn.t(), GBrain.Accounts.User.t()) :: Plug.Conn.t()
  def sign_in(%Plug.Conn{} = conn, %GBrain.Accounts.User{} = user) do
    Plug.Test.init_test_session(conn, test_auth_session(user))
  end

  @doc """
  Build a session-map shape suitable for handing directly to a
  LiveView `on_mount/4` callback (which takes the bare session map,
  not a conn).

  Use this in unit tests of mount hooks that need to look like a
  signed-in user — `OvertonOnly.on_mount/4`, `Ministry.Auth.on_mount/4`,
  etc. Creates a real `sessions` row so the hook's session-resolution
  works end-to-end against the DB.
  """
  @spec test_auth_session(GBrain.Accounts.User.t()) :: map()
  def test_auth_session(%GBrain.Accounts.User{} = user) do
    {:ok, %{id: id}} = GBrain.Accounts.create_session(user)
    %{"sessions" => [id], "session" => id}
  end

  @doc """
  Read the user_id of the active session in `conn`'s cookie. Replaces
  the old `get_session(conn, :user_id)` check — that key isn't set in
  this model. Returns `nil` if no active session.
  """
  @spec active_session_user_id(Plug.Conn.t()) :: integer() | nil
  def active_session_user_id(%Plug.Conn{} = conn) do
    id = Plug.Conn.get_session(conn, :session)

    case id && GBrain.Accounts.get_active_session(id) do
      %GBrain.Accounts.Session{user_id: user_id} -> user_id
      _ -> nil
    end
  end
end
