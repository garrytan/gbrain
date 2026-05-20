defmodule GBrainWeb.Plugs.InferenceProxyTest do
  @moduledoc """
  Auth + shutoff bailout tests for the outbound inference proxy.
  These paths bail before any upstream HTTP call, so no Bypass / Req
  mock surface is needed. The happy path (real upstream forwarding)
  is verified during the staging smoke test (see docs/healthcheck.md →
  boot timeline).
  """
  use GBrainWeb.ConnCase, async: false

  import GBrain.TestHelpers
  import Ecto.Query

  alias GBrain.Inference
  alias GBrain.Inference.Usage
  alias GBrain.Harnesses
  alias GBrain.Repo

  setup do
    org = org_fixture()
    harness = harness_fixture(org)

    # record_entitlement stamps a :platform inference attachment as a
    # side effect — the proxy now refuses unattached brains. Tests that
    # need a BYOK / unattached harness override this in their own setup.
    {:ok, _ent} = Harnesses.record_entitlement(harness, "sub_test_proxy", "explorer")
    {:ok, token} = Inference.mint_token({:harness, harness.id})

    %{harness: harness, token: token}
  end

  describe "auth bailouts" do
    test "missing both x-api-key and Authorization → 401", %{conn: conn} do
      conn = post(conn, ~p"/inference/anthropic/v1/messages", %{})
      assert conn.status == 401
      assert Jason.decode!(conn.resp_body)["error"] == "unauthorized"
    end

    test "empty x-api-key → 401", %{conn: conn} do
      conn =
        conn
        |> put_req_header("x-api-key", "")
        |> post(~p"/inference/anthropic/v1/messages", %{})

      assert conn.status == 401
    end

    test "Authorization without Bearer prefix → 401", %{conn: conn} do
      conn =
        conn
        |> put_req_header("authorization", "Basic dXNlcjpwYXNz")
        |> post(~p"/inference/anthropic/v1/messages", %{})

      assert conn.status == 401
    end

    test "unknown token → 401", %{conn: conn} do
      conn =
        conn
        |> put_req_header("x-api-key", "gbi_doesnotexist")
        |> post(~p"/inference/anthropic/v1/messages", %{"model" => "claude-haiku-4-5"})

      assert conn.status == 401
    end

    test "revoked token → 401", %{conn: conn, harness: harness, token: token} do
      :ok = Inference.revoke_token({:harness, harness.id})

      conn =
        conn
        |> put_req_header("x-api-key", token)
        |> post(~p"/inference/anthropic/v1/messages", %{"model" => "claude-haiku-4-5"})

      assert conn.status == 401
    end

    test "401 response includes WWW-Authenticate (RFC 6750)", %{conn: conn} do
      conn = post(conn, ~p"/inference/anthropic/v1/messages", %{})
      assert conn.status == 401
      assert ["Bearer realm=\"gbrain-inference\""] = get_resp_header(conn, "www-authenticate")
    end

    test "x-api-key with surrounding whitespace is trimmed, not silently rejected",
         %{conn: conn, token: token} do
      conn =
        conn
        |> put_req_header("x-api-key", "  #{token}  ")
        |> post(~p"/inference/anthropic/v1/messages", %{"model" => "claude-haiku-4-5-20251001"})

      # Auth passed (got further than 401). 502 is fine — no real provider
      # key configured in test env.
      refute conn.status == 401
    end

    test "Bearer scheme is case-insensitive per RFC 6750",
         %{conn: conn, token: token} do
      for scheme <- ["Bearer", "bearer", "BEARER", "BeArEr"] do
        c =
          build_conn()
          |> put_req_header("authorization", "#{scheme} #{token}")
          |> post(~p"/inference/anthropic/v1/messages", %{
            "model" => "claude-haiku-4-5-20251001"
          })

        refute c.status == 401, "scheme #{inspect(scheme)} unexpectedly rejected"
      end
    end
  end

  describe "attribution" do
    test "shutoff row attributes to NULL paid_by_org_id (system would have paid)",
         %{
           conn: conn,
           harness: harness,
           token: token
         } do
      :ok = Inference.shutoff({:harness, harness.id}, "smoke test")

      conn
      |> put_req_header("x-api-key", token)
      |> post(~p"/inference/anthropic/v1/messages", %{"model" => "claude-haiku-4-5"})

      row =
        Repo.one(
          from(u in Usage,
            where: u.harness_id == ^harness.id,
            order_by: [desc: u.inserted_at],
            limit: 1
          )
        )

      assert row.status == "shutoff"
      assert is_nil(row.paid_by_org_id), "system-default shutoff must record NULL paid_by_org_id"
    end
  end

  describe "shutoff bailout" do
    test "shutoff → 429 + a usage row tagged shutoff", %{
      conn: conn,
      harness: harness,
      token: token
    } do
      :ok = Inference.shutoff({:harness, harness.id}, "smoke test")

      conn =
        conn
        |> put_req_header("x-api-key", token)
        |> post(~p"/inference/anthropic/v1/messages", %{"model" => "claude-haiku-4-5"})

      assert conn.status == 429
      assert Jason.decode!(conn.resp_body)["error"] == "inference_shutoff"

      row =
        Repo.one(
          from(u in Usage,
            where: u.harness_id == ^harness.id,
            order_by: [desc: u.inserted_at],
            limit: 1
          )
        )

      assert row.status == "shutoff"
    end

    test "429 response includes Retry-After (RFC 6585)",
         %{conn: conn, harness: harness, token: token} do
      :ok = Inference.shutoff({:harness, harness.id}, "smoke test")

      conn =
        conn
        |> put_req_header("x-api-key", token)
        |> post(~p"/inference/anthropic/v1/messages", %{"model" => "claude-haiku-4-5-20251001"})

      assert conn.status == 429
      assert ["60"] = get_resp_header(conn, "retry-after")
    end
  end

  # Rotation-window auth acceptance is covered at the context level in
  # GBrain.InferenceTest — the plug-level path is the same `find_consumer_by_token`
  # call, so we don't double-test it here (and we'd have to either
  # stub Req or hit api.anthropic.com to assert anything past the auth
  # gate). Happy-path upstream forwarding gets verified during the
  # staging smoke test (see docs/healthcheck.md → boot timeline).

  describe "pre-flight credit gate" do
    test "402 when both buckets are below the pre-flight minimum",
         %{conn: conn, token: token} do
      # No allowance_periods row + no customer_credits = combined 0 < 10c
      conn =
        conn
        |> put_req_header("x-api-key", token)
        |> post(~p"/inference/anthropic/v1/messages", %{"model" => "claude-haiku-4-5"})

      assert conn.status == 402
      body = Jason.decode!(conn.resp_body)
      assert body["error"] == "out_of_credit"
      # Customer-facing message; no internal vocab.
      refute body["message"] =~ "allowance"
      refute body["message"] =~ "mothership"
      # The 402 message carries the brain's Settings URL so openclaw
      # surfaces a clickable destination in the chat error. Pinned so
      # a future refactor doesn't strip the URL silently.
      assert body["message"] =~ "/workspace/harnesses/"
      assert body["message"] =~ "/settings"
    end

    test "no usage row is written when pre-flight rejects",
         %{conn: conn, harness: harness, token: token} do
      # Distinct from the shutoff path which DOES write a forensics row —
      # pre-flight rejects an unsent call; nothing happened, nothing to record.
      conn
      |> put_req_header("x-api-key", token)
      |> post(~p"/inference/anthropic/v1/messages", %{"model" => "claude-haiku-4-5"})

      count =
        Repo.aggregate(from(u in Usage, where: u.harness_id == ^harness.id), :count)

      assert count == 0
    end

    test "pre-flight gate passes when customer credits cover the minimum",
         %{conn: conn, harness: harness, token: _token} do
      # Top up customer credits. The actual call will still fail because
      # we don't stub Req — but it should fail downstream (upstream error /
      # missing key), not at the pre-flight gate.
      org =
        GBrain.Repo.get!(
          GBrain.Orgs.Org,
          GBrain.Repo.get!(GBrain.Harnesses.Harness, harness.id).org_id
        )

      org |> Ecto.Changeset.change(customer_credits_cents: 500) |> Repo.update!()

      # We just assert the gate didn't fire — i.e., status is NOT 402.
      # (Won't be 200 either; we don't stub the upstream.)
      conn =
        conn
        |> put_req_header(
          "x-api-key",
          _token = elem(GBrain.Inference.mint_token({:harness, harness.id}), 1)
        )
        |> post(~p"/inference/anthropic/v1/messages", %{"model" => "claude-haiku-4-5"})

      refute conn.status == 402
    end
  end
end
