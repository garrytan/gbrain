defmodule GBrainWeb.Gates.PunchControllerTest do
  @moduledoc """
  /gate/punch — both verbs. The show endpoint always renders; submit
  branches on token validity with per-reason copy. Each reason_message
  clause maps a single Token.verify error atom to a customer string —
  pin them so a future Token.verify refactor doesn't silently drop one.
  """

  use GBrainWeb.ConnCase, async: false

  alias GBrain.Gates.Token

  setup do
    prior = Application.get_env(:gbrain, :gate_secret)
    Application.put_env(:gbrain, :gate_secret, "test-gate-secret-32-bytes-or-more-please")

    on_exit(fn ->
      if prior,
        do: Application.put_env(:gbrain, :gate_secret, prior),
        else: Application.delete_env(:gbrain, :gate_secret)
    end)

    :ok
  end

  describe "GET /gate/punch" do
    test "always renders the punch form (200)", %{conn: conn} do
      conn = get(conn, "/gate/punch")
      assert html_response(conn, 200)
    end
  end

  describe "POST /gate/punch" do
    test "valid token → sets the gate-pass cookie + redirects to /", %{conn: conn} do
      {:ok, token} =
        Token.mint(
          audience: conn.host,
          ttl_seconds: 60,
          label: "test"
        )

      conn = post(conn, "/gate/punch", %{"token" => token})

      assert redirected_to(conn) == "/"
      assert conn.resp_cookies["gbrain_gate_pass"]
    end

    test "expired token → re-renders form with 'expired' copy", %{conn: conn} do
      # Mint with TTL = 1, sleep past it.
      {:ok, token} = Token.mint(audience: conn.host, ttl_seconds: 1, label: "test")
      :timer.sleep(1_100)

      conn = post(conn, "/gate/punch", %{"token" => token})
      body = html_response(conn, 200)

      assert body =~ "expired"
    end

    test "wrong-audience token → re-renders with 'not for this site' copy",
         %{conn: conn} do
      {:ok, token} = Token.mint(audience: "other.example.com", ttl_seconds: 60, label: "test")
      conn = post(conn, "/gate/punch", %{"token" => token})

      body = html_response(conn, 200)
      assert body =~ "isn&#39;t for this site"
    end

    test "garbage token → re-renders with generic 'isn't valid' copy", %{conn: conn} do
      conn = post(conn, "/gate/punch", %{"token" => "not-a-real-jwt"})
      body = html_response(conn, 200)
      assert body =~ "isn&#39;t valid"
    end

    test "missing/empty token → re-renders with 'paste a token'", %{conn: conn} do
      conn = post(conn, "/gate/punch", %{})
      body = html_response(conn, 200)
      assert body =~ "Paste a token" || body =~ "paste a token"
    end
  end
end
