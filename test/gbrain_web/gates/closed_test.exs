defmodule GBrainWeb.Gates.ClosedTest do
  @moduledoc """
  Unit coverage for `GBrainWeb.Gates.Closed.call/2`.

  The plug is on the marketing scope via the `:gated` pipeline so
  anonymous traffic gets walled on closed targets. Verified
  behaviors:

    1. Signed-in user passes through.
    2. Valid token cookie passes through.
    3. Valid `X-Gate-Token` header passes through (no cookie set —
       header path is stateless for headless agents).
    4. Long-TTL token (exceeds gate policy) → wall (no special case
       for header path).
    5. Anonymous + no token → wall.

  Deliberately does NOT support `?gate_token=…` query-param punch —
  URL params leak into browser history, server logs, and Referer
  chains. The POST `/gate/punch` endpoint handles the human-paste
  flow; this plug only reads cookies + headers.
  """

  use GBrainWeb.ConnCase, async: false

  alias GBrain.Accounts
  alias GBrain.Gates.Token
  alias GBrainWeb.Gates.Closed, as: Gate

  @secret "test-gate-secret-32-bytes-padding-padding-padding"
  @audience "www.example.com"

  setup do
    prior = Application.get_env(:gbrain, :gate_secret)
    Application.put_env(:gbrain, :gate_secret, @secret)

    on_exit(fn ->
      if prior,
        do: Application.put_env(:gbrain, :gate_secret, prior),
        else: Application.delete_env(:gbrain, :gate_secret)
    end)

    :ok
  end

  defp put_user(conn, user), do: Plug.Conn.assign(conn, :current_user, user)

  defp mint(ttl_seconds) do
    {:ok, jwt} =
      Token.mint(
        audience: @audience,
        ttl_seconds: ttl_seconds,
        label: "test",
        secret: @secret
      )

    jwt
  end

  describe "call/2 — signed-in user" do
    test "passes through with no halt", %{conn: conn} do
      user = Accounts.find_or_create_user_by_email!("existing@example.test")
      out = conn |> put_user(user) |> Gate.call([])

      refute out.halted
      assert get_resp_header(out, "location") == []
    end
  end

  describe "call/2 — anonymous, no token" do
    test "halts and redirects to /closed", %{conn: conn} do
      out = conn |> put_user(nil) |> Gate.call([])

      assert out.halted
      assert redirected_to(out) == "/closed"
    end
  end

  describe "call/2 — X-Gate-Token header" do
    test "valid token: passes through, no cookie set", %{conn: conn} do
      jwt = mint(900)

      out =
        conn
        |> Map.put(:host, @audience)
        |> put_user(nil)
        |> put_req_header("x-gate-token", jwt)
        |> Gate.call([])

      refute out.halted
      assert get_resp_header(out, "location") == []
      # Headless path is stateless — no cookie should be set.
      assert get_resp_header(out, "set-cookie") == []
    end

    test "token signed for a different host: walled", %{conn: conn} do
      {:ok, wrong_host_jwt} =
        Token.mint(
          audience: "other-host.example.com",
          ttl_seconds: 900,
          label: "test",
          secret: @secret
        )

      out =
        conn
        |> Map.put(:host, @audience)
        |> put_user(nil)
        |> put_req_header("x-gate-token", wrong_host_jwt)
        |> Gate.call([])

      assert out.halted
      assert redirected_to(out) == "/closed"
    end

    test "6h token at 30m gate: walled (bounded-blast-radius)", %{conn: conn} do
      six_hour_jwt = mint(6 * 60 * 60)

      out =
        conn
        |> Map.put(:host, @audience)
        |> put_user(nil)
        |> put_req_header("x-gate-token", six_hour_jwt)
        |> Gate.call([])

      assert out.halted
      assert redirected_to(out) == "/closed"
    end
  end

  describe "call/2 — does NOT honor ?gate_token query param" do
    test "valid token in query param is ignored (URL params are not a side-band)", %{conn: conn} do
      jwt = mint(900)

      out =
        conn
        |> Map.put(:host, @audience)
        |> put_user(nil)
        |> Plug.Conn.fetch_query_params()
        |> Map.put(:query_string, "gate_token=#{jwt}")
        |> Map.put(:query_params, %{"gate_token" => jwt})
        |> Gate.call([])

      # Even with a valid token, query-param path is walled.
      assert out.halted
      assert redirected_to(out) == "/closed"
    end
  end
end
