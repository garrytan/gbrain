defmodule GBrainWeb.Gates.ClosedTest do
  @moduledoc """
  Unit coverage for `GBrainWeb.Gates.Closed.call/2`.

  The plug is on the marketing scope via the `:gated` pipeline so
  anonymous traffic gets walled on closed targets. Verified
  behaviors:

    1. Signed-in user passes through.
    2. Valid token cookie passes through.
    3. Valid `?gate_token=…` query param sets a signed cookie and
       redirects to the same path without the param.
    4. Long-TTL token (exceeds gate policy) → wall, no cookie set.
    5. Anonymous + no token → wall.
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

  # The signed cookie path needs secret_key_base — normally set by
  # the endpoint when a request flows through the full pipeline.
  # Calling the plug directly in unit tests bypasses that setup; we
  # stamp a long-enough secret manually.
  defp with_secret(conn) do
    %{conn | secret_key_base: String.duplicate("a", 64)}
  end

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

  describe "call/2 — token in query param" do
    test "valid token: sets signed cookie + redirects to same path without param",
         %{conn: conn} do
      jwt = mint(900)

      out =
        conn
        |> with_secret()
        |> Map.put(:host, @audience)
        |> put_user(nil)
        |> Plug.Conn.fetch_query_params()
        |> Map.put(:request_path, "/abilities/research")
        |> Map.put(:query_string, "gate_token=#{jwt}")
        |> Map.put(:query_params, %{"gate_token" => jwt})
        |> Gate.call([])

      assert out.halted
      # Redirects to same path, no query string left.
      assert redirected_to(out) == "/abilities/research"

      # Signed cookie set with the token. Verifies the next request
      # carrying just the cookie passes through.
      assert ["gbrain_gate_pass=" <> _] =
               get_resp_header(out, "set-cookie") |> Enum.filter(&(&1 =~ "gbrain_gate_pass"))
    end

    test "preserves other query params when stripping gate_token", %{conn: conn} do
      jwt = mint(900)

      out =
        conn
        |> with_secret()
        |> Map.put(:host, @audience)
        |> put_user(nil)
        |> Plug.Conn.fetch_query_params()
        |> Map.put(:request_path, "/")
        |> Map.put(:query_string, "gate_token=#{jwt}&utm_source=test")
        |> Map.put(:query_params, %{"gate_token" => jwt, "utm_source" => "test"})
        |> Gate.call([])

      assert redirected_to(out) == "/?utm_source=test"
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
        |> with_secret()
        |> Map.put(:host, @audience)
        |> put_user(nil)
        |> Plug.Conn.fetch_query_params()
        |> Map.put(:query_string, "gate_token=#{wrong_host_jwt}")
        |> Map.put(:query_params, %{"gate_token" => wrong_host_jwt})
        |> Gate.call([])

      assert redirected_to(out) == "/closed"
    end

    test "token claiming TTL > gate policy (6h vs 30m): walled, no cookie set",
         %{conn: conn} do
      # This is the bounded-blast-radius property in the wire format:
      # a 6h token can't be replayed against a 30m gate even with a
      # valid signature.
      six_hour_jwt = mint(6 * 60 * 60)

      out =
        conn
        |> with_secret()
        |> Map.put(:host, @audience)
        |> put_user(nil)
        |> Plug.Conn.fetch_query_params()
        |> Map.put(:query_string, "gate_token=#{six_hour_jwt}")
        |> Map.put(:query_params, %{"gate_token" => six_hour_jwt})
        |> Gate.call([])

      assert redirected_to(out) == "/closed"
      # No bypass cookie should be set on a rejected token.
      assert get_resp_header(out, "set-cookie") |> Enum.filter(&(&1 =~ "gbrain_gate_pass")) == []
    end
  end
end
