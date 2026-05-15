defmodule GBrainWeb.Plugs.RemoteIpTest do
  use ExUnit.Case, async: false

  import Plug.Test
  import Plug.Conn

  alias GBrainWeb.Plugs.RemoteIp

  setup do
    # `:target` lives in app config. Each test that needs it sets it
    # via `with_target/2` so we can guarantee both branches are
    # exercised. Restore afterward.
    original = Application.get_env(:gbrain, :target)

    on_exit(fn ->
      case original do
        nil -> Application.delete_env(:gbrain, :target)
        v -> Application.put_env(:gbrain, :target, v)
      end
    end)

    :ok
  end

  defp with_target(value, fun) do
    Application.put_env(:gbrain, :target, value)

    try do
      fun.()
    after
      Application.delete_env(:gbrain, :target)
    end
  end

  defp request(headers) do
    Enum.reduce(headers, conn(:get, "/"), fn {k, v}, c -> put_req_header(c, k, v) end)
  end

  describe "trusted deployment (target set)" do
    test "replaces remote_ip with the IPv4 in Fly-Client-IP" do
      with_target("staging", fn ->
        conn = request([{"fly-client-ip", "203.0.113.42"}]) |> RemoteIp.call([])
        assert conn.remote_ip == {203, 0, 113, 42}
      end)
    end

    test "replaces remote_ip with an IPv6 value" do
      with_target("staging", fn ->
        conn =
          request([{"fly-client-ip", "2001:db8::1"}])
          |> RemoteIp.call([])

        assert conn.remote_ip == {8193, 3512, 0, 0, 0, 0, 0, 1}
      end)
    end

    test "trims surrounding whitespace" do
      with_target("staging", fn ->
        conn = request([{"fly-client-ip", "  198.51.100.7  "}]) |> RemoteIp.call([])
        assert conn.remote_ip == {198, 51, 100, 7}
      end)
    end

    test "ignores a malformed header value (leaves remote_ip untouched)" do
      with_target("staging", fn ->
        original = conn(:get, "/").remote_ip

        conn =
          request([{"fly-client-ip", "not-an-ip"}])
          |> RemoteIp.call([])

        assert conn.remote_ip == original
      end)
    end

    test "ignores an empty header value" do
      with_target("staging", fn ->
        original = conn(:get, "/").remote_ip

        conn = request([{"fly-client-ip", ""}]) |> RemoteIp.call([])
        assert conn.remote_ip == original
      end)
    end

    test "no header means no change" do
      with_target("staging", fn ->
        original = conn(:get, "/").remote_ip
        conn = conn(:get, "/") |> RemoteIp.call([])
        assert conn.remote_ip == original
      end)
    end
  end

  describe "untrusted environment (target unset)" do
    test "ignores Fly-Client-IP entirely — refuses to trust the header outside a deployed target" do
      original = conn(:get, "/").remote_ip

      # No with_target — config is unset.
      conn = request([{"fly-client-ip", "203.0.113.42"}]) |> RemoteIp.call([])
      assert conn.remote_ip == original
    end
  end
end
