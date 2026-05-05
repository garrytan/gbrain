defmodule GBrainWeb.Plugs.CanonicalHostTest do
  use ExUnit.Case, async: false

  import Plug.Test

  alias GBrainWeb.Plugs.CanonicalHost

  setup do
    prior = Application.get_env(:gbrain, :canonical_host)

    on_exit(fn ->
      if prior == nil,
        do: Application.delete_env(:gbrain, :canonical_host),
        else: Application.put_env(:gbrain, :canonical_host, prior)
    end)

    :ok
  end

  describe "no-op behavior" do
    test "when :canonical_host is unset, passes the conn through unchanged" do
      Application.delete_env(:gbrain, :canonical_host)

      conn =
        :get
        |> conn("https://gbrain-production.fly.dev/foo")
        |> CanonicalHost.call([])

      refute conn.halted
      assert conn.resp_body == nil
    end

    test "when :canonical_host is empty string, passes the conn through" do
      Application.put_env(:gbrain, :canonical_host, "")

      conn =
        :get
        |> conn("https://anything.example/foo")
        |> CanonicalHost.call([])

      refute conn.halted
    end

    test "when host already matches canonical, passes through" do
      Application.put_env(:gbrain, :canonical_host, "gbrain.io")

      conn =
        :get
        |> conn("https://gbrain.io/trust")
        |> CanonicalHost.call([])

      refute conn.halted
    end
  end

  describe "redirects" do
    setup do
      Application.put_env(:gbrain, :canonical_host, "gbrain.io")
      :ok
    end

    test "GET on a non-canonical host 301s to https://canonical/<path>" do
      conn =
        :get
        |> conn("https://gbrain-production.fly.dev/trust/privacy")
        |> CanonicalHost.call([])

      assert conn.halted
      assert conn.status == 301

      assert Plug.Conn.get_resp_header(conn, "location") ==
               ["https://gbrain.io/trust/privacy"]
    end

    test "preserves the query string" do
      conn =
        :get
        |> conn("https://www.gbrain.io/abilities/x?ref=launch&utm=email")
        |> CanonicalHost.call([])

      assert Plug.Conn.get_resp_header(conn, "location") ==
               ["https://gbrain.io/abilities/x?ref=launch&utm=email"]
    end

    test "HEAD also gets 301" do
      conn =
        :head
        |> conn("https://gbrain-production.fly.dev/")
        |> CanonicalHost.call([])

      assert conn.status == 301
    end

    test "POST gets 308 (method-preserving) so body isn't silently dropped" do
      conn =
        :post
        |> conn("https://www.gbrain.io/webhook/stripe", "irrelevant")
        |> CanonicalHost.call([])

      assert conn.halted
      assert conn.status == 308

      assert Plug.Conn.get_resp_header(conn, "location") ==
               ["https://gbrain.io/webhook/stripe"]
    end

    test "force https on redirect even when the request came in over http" do
      conn =
        :get
        |> conn("http://gbrain-production.fly.dev/")
        |> CanonicalHost.call([])

      assert Plug.Conn.get_resp_header(conn, "location") ==
               ["https://gbrain.io/"]
    end
  end
end
