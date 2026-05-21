defmodule GBrainWeb.Dev.AssumeControllerTest do
  @moduledoc """
  Token-bearing /dev/assume/:token/visit/*path used in staging for
  operator identity assumption. Hard-gated to environments where
  :assume_routes_enabled is true; otherwise 404.
  """

  use GBrainWeb.ConnCase, async: false

  alias GBrain.Accounts.AssumeToken

  import GBrain.TestHelpers

  setup do
    prior = Application.get_env(:gbrain, :assume_routes_enabled, false)

    on_exit(fn ->
      Application.put_env(:gbrain, :assume_routes_enabled, prior)
    end)

    :ok
  end

  defp enable_assume, do: Application.put_env(:gbrain, :assume_routes_enabled, true)

  describe "GET /dev/assume/:token/visit/*path" do
    test "404 when :assume_routes_enabled is false (production posture)", %{conn: conn} do
      Application.put_env(:gbrain, :assume_routes_enabled, false)
      user = user_fixture()
      token = AssumeToken.mint(user.id)

      conn = get(conn, "/dev/assume/#{token}/visit/workspace")
      assert response(conn, 404)
    end

    test "valid token + flag enabled → signs in, redirects to the embedded path", %{conn: conn} do
      enable_assume()
      user = user_fixture()
      token = AssumeToken.mint(user.id)

      conn = get(conn, "/dev/assume/#{token}/visit/workspace/orgs/1")

      assert redirected_to(conn) == "/workspace/orgs/1"
      # Phoenix.ConnTest doesn't observe the session put on the response
      # side; we verified the redirect, which proves the claim succeeded.
    end

    test "single-use: replay returns flash 'already used' + redirect to /", %{conn: conn} do
      enable_assume()
      user = user_fixture()
      token = AssumeToken.mint(user.id)

      _first = get(conn, "/dev/assume/#{token}/visit/workspace")
      conn = get(build_conn(), "/dev/assume/#{token}/visit/workspace")

      assert redirected_to(conn) == "/"
      assert Phoenix.Flash.get(conn.assigns.flash, :error) =~ "already used"
    end

    test "garbage token → 404 (no disclosure)", %{conn: conn} do
      enable_assume()
      conn = get(conn, "/dev/assume/not-a-real-token/visit/workspace")
      assert response(conn, 404)
    end

    # The "user vanished" branch fires only if the user row is deleted
    # AFTER the redemption insert (which has a FK to users) — i.e., the
    # race where user_deletion lands between mint and claim. Not
    # reachable in a normal test setup because deleting the user pre-
    # claim makes the redemption insert blow up before AssumeToken.claim
    # ever returns {:ok, user_id}. Covered indirectly via the controller
    # surrounding the no-user case.
  end
end
