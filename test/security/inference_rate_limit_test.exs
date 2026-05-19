defmodule GBrainWeb.Plugs.InferenceRateLimit.Test do
  @moduledoc """
  Per-token rate-limit contract for the `/inference/*` proxy. Spend
  gates inside `InferenceProxy` cap how much money a tenant can burn;
  this plug caps how many requests they can fire per second so
  infrastructure (DB writes, upstream provider quota) doesn't melt
  before the spend gate trips. See `GBrainWeb.Plugs.InferenceRateLimit`.
  """
  use GBrainWeb.ConnCase, async: false

  import GBrain.TestHelpers

  alias GBrain.Inference
  alias GBrain.Harnesses.Entitlement, as: HarnessEntitlement
  alias GBrain.Repo

  setup do
    prior = Application.get_env(:gbrain, :rate_limit_enabled)
    Application.put_env(:gbrain, :rate_limit_enabled, true)
    :ets.delete_all_objects(GBrain.RateLimit)

    on_exit(fn ->
      case prior do
        nil -> Application.delete_env(:gbrain, :rate_limit_enabled)
        v -> Application.put_env(:gbrain, :rate_limit_enabled, v)
      end
    end)

    org = org_fixture()
    harness = harness_fixture(org)
    {:ok, _ent} = HarnessEntitlement.changeset(%{harness_id: harness.id}) |> Repo.insert()
    {:ok, token} = Inference.mint_token({:harness, harness.id})

    %{harness: harness, token: token}
  end

  describe "per-token throttle on /inference/*" do
    test "returns 429 + Retry-After once a token exceeds 300 req/min", %{
      conn: conn,
      token: token
    } do
      # Drive the limiter directly past the limit. We do not need
      # to fire 300 real HTTP requests — the limiter's state is
      # what's under test, and `:inference` is the documented bucket
      # the plug uses.
      for _ <- 1..300 do
        assert :ok = GBrain.RateLimit.check(:inference, "token:" <> token, 300, 60)
      end

      # The 301st request through the actual /inference pipeline
      # must come back 429 with a Retry-After header — proving the
      # plug is wired into the router AND keys by the same token
      # the proxy would use.
      resp =
        conn
        |> put_req_header("x-api-key", token)
        |> post(~p"/inference/anthropic/v1/messages", %{"model" => "claude-haiku-4-5"})

      assert resp.status == 429
      assert [retry_after] = get_resp_header(resp, "retry-after")
      assert {n, ""} = Integer.parse(retry_after)
      assert n >= 1 and n <= 60
    end

    test "anonymous requests (no token) fall back to per-IP keying", %{conn: conn} do
      # 300 IP-keyed pings to exhaust the bucket for this test client.
      ip = conn.remote_ip |> :inet.ntoa() |> to_string()

      for _ <- 1..300 do
        assert :ok = GBrain.RateLimit.check(:inference, "ip:" <> ip, 300, 60)
      end

      resp = post(conn, ~p"/inference/anthropic/v1/messages", %{"model" => "claude-haiku-4-5"})

      assert resp.status == 429
      assert [_] = get_resp_header(resp, "retry-after")
    end

    test "isolated tokens don't share a bucket", %{conn: conn, harness: harness, token: token_a} do
      # Same org, fresh token. Exhausting token_a must not throttle token_b.
      {:ok, token_b} = Inference.mint_token({:harness, harness.id})

      for _ <- 1..300 do
        assert :ok = GBrain.RateLimit.check(:inference, "token:" <> token_a, 300, 60)
      end

      # token_b should still pass the rate-limit plug — even though
      # the request will fail downstream for other reasons (no real
      # upstream provider in test), it must NOT 429.
      resp =
        conn
        |> put_req_header("x-api-key", token_b)
        |> post(~p"/inference/anthropic/v1/messages", %{"model" => "claude-haiku-4-5"})

      refute resp.status == 429,
             "token_b was throttled even though only token_a exhausted its bucket"
    end
  end
end
