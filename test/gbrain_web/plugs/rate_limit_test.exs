defmodule GBrainWeb.Plugs.RateLimitTest do
  @moduledoc """
  Plug-layer coverage for the per-IP rate limiter. The underlying
  `GBrain.RateLimit` counter is tested elsewhere; here we pin the
  plug glue:

    - `init/1` extracts and validates the required opts
    - `call/2` short-circuits when `:rate_limit_enabled` is false
      (the default in test env — every test would otherwise share
      the 127.0.0.1 bucket and trip each other)
    - `call/2` returns 429 with a `retry-after` header when the
      bucket trips, and emits a telemetry event
  """

  use ExUnit.Case, async: false
  import Plug.Test

  alias GBrainWeb.Plugs.RateLimit

  setup do
    # Reset the ETS bucket so tests don't leak counts.
    :ets.delete_all_objects(GBrain.RateLimit)

    prior = Application.get_env(:gbrain, :rate_limit_enabled, true)

    on_exit(fn ->
      Application.put_env(:gbrain, :rate_limit_enabled, prior)
    end)

    :ok
  end

  describe "init/1" do
    test "extracts required opts into a map" do
      cfg = RateLimit.init(bucket: :test, limit: 10, window: 60)
      assert cfg == %{bucket: :test, limit: 10, window: 60}
    end

    test "raises if a required opt is missing" do
      assert_raise KeyError, fn -> RateLimit.init(limit: 10, window: 60) end
      assert_raise KeyError, fn -> RateLimit.init(bucket: :x, window: 60) end
      assert_raise KeyError, fn -> RateLimit.init(bucket: :x, limit: 10) end
    end
  end

  describe "call/2" do
    setup do
      cfg = RateLimit.init(bucket: :plug_test, limit: 3, window: 60)
      %{cfg: cfg}
    end

    test "no-op when :rate_limit_enabled is false (test default)", %{cfg: cfg} do
      Application.put_env(:gbrain, :rate_limit_enabled, false)

      conn = conn(:get, "/")
      out = RateLimit.call(conn, cfg)
      refute out.halted
    end

    test "lets the request through while under the limit", %{cfg: cfg} do
      Application.put_env(:gbrain, :rate_limit_enabled, true)

      out = conn(:get, "/") |> RateLimit.call(cfg)
      refute out.halted
      assert out.status == nil
    end

    test "trips at the limit: 429 + retry-after header + halted", %{cfg: cfg} do
      Application.put_env(:gbrain, :rate_limit_enabled, true)

      # Drain the bucket so the next call trips.
      for _ <- 1..3, do: GBrain.RateLimit.check(:plug_test, "127.0.0.1", 3, 60)

      out = conn(:get, "/") |> RateLimit.call(cfg)

      assert out.halted
      assert out.status == 429
      assert out.resp_body == "Too Many Requests"
      [retry_after] = Plug.Conn.get_resp_header(out, "retry-after")
      assert String.to_integer(retry_after) > 0
    end

    test "emits :gbrain :rate_limit :exceeded telemetry on a trip", %{cfg: cfg} do
      Application.put_env(:gbrain, :rate_limit_enabled, true)

      handler_id = :erlang.unique_integer([:positive])
      parent = self()

      :telemetry.attach(
        handler_id,
        [:gbrain, :rate_limit, :exceeded],
        fn _evt, measurements, metadata, _ ->
          send(parent, {:telemetry, measurements, metadata})
        end,
        nil
      )

      try do
        for _ <- 1..3, do: GBrain.RateLimit.check(:plug_test, "127.0.0.1", 3, 60)
        conn(:get, "/some/path") |> RateLimit.call(cfg)

        assert_receive {:telemetry, %{retry_after: _ra},
                        %{bucket: :plug_test, ip: "127.0.0.1", path: "/some/path"}},
                       500
      after
        :telemetry.detach(handler_id)
      end
    end
  end
end
