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

    test "OpenAI embeddings route also rejects unauth (separate controller action)",
         %{conn: conn} do
      conn = post(conn, ~p"/inference/openai/v1/embeddings", %{})
      assert conn.status == 401
    end

    test "OpenAI bare embeddings route (no /v1) also rejects unauth",
         %{conn: conn} do
      # The SDK might be configured without `/v1` in baseURL; both
      # paths route to openai_embeddings.
      conn = post(conn, ~p"/inference/openai/embeddings", %{})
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

  describe "attachment authorization gate" do
    # The default setup attaches Explorer (:platform), which passes the
    # authorization gate. These tests bypass that to exercise the
    # refusal branches.

    test "BYOK harness with no customer key → 402 + byok_missing_customer_key + setup-key URL" do
      org = org_fixture()
      h = harness_fixture(org)
      {:ok, _} = Harnesses.record_entitlement(h, nil, "bring-your-own-key")

      # record_entitlement on a BYOK harness with no org customer key
      # leaves the harness UNATTACHED — that's exactly the case
      # `:byok_missing_customer_key` is supposed to catch.
      {:ok, token} = Inference.mint_token({:harness, h.id})

      log =
        ExUnit.CaptureLog.capture_log(fn ->
          conn =
            build_conn()
            |> put_req_header("x-api-key", token)
            |> post(~p"/inference/anthropic/v1/messages", %{"model" => "claude-haiku-4-5"})

          assert conn.status == 402
          body = Jason.decode!(conn.resp_body)
          assert body["error"] == "byok_missing_customer_key"
          assert body["message"] =~ "/workspace/harnesses/#{h.id}/setup-key"
          # No internal vocab in user-facing copy.
          refute body["message"] =~ "attachment"
          refute body["message"] =~ "custodian"
        end)

      assert log =~ "BYOK harness=#{h.id} attempted inference without a customer key"
    end

    test "non-BYOK brain with no attachment row → 402 + inference_unattached + error log" do
      # Set up a harness with NO entitlement so record_entitlement
      # doesn't fire an :platform attachment — this is the "broken
      # state" the second 402 branch defends against.
      org = org_fixture()
      h = harness_fixture(org)
      {:ok, token} = Inference.mint_token({:harness, h.id})

      log =
        ExUnit.CaptureLog.capture_log(fn ->
          conn =
            build_conn()
            |> put_req_header("x-api-key", token)
            |> post(~p"/inference/anthropic/v1/messages", %{"model" => "claude-haiku-4-5"})

          assert conn.status == 402
          body = Jason.decode!(conn.resp_body)
          assert body["error"] == "inference_unattached"
          assert body["message"] =~ "/workspace/harnesses/#{h.id}/setup-key"
        end)

      # `inference_unattached` logs at error level — it should never
      # happen post-backfill, so a single hit pages an operator.
      assert log =~ "harness=#{h.id} has no inference attachment"
    end
  end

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

  # ──────────────────────────────────────────────────────────────────
  # Upstream-call coverage — Req.Test stubs return canned responses
  # per test, no fake backend. We're checking the metering math runs
  # end-to-end (auth → forward → usage extraction → bucket debit).
  # ──────────────────────────────────────────────────────────────────

  describe "upstream forward + metering" do
    setup %{harness: harness} do
      # Top up customer credits so the pre-flight gate doesn't fire.
      org = Repo.get!(GBrain.Orgs.Org, harness.org_id)
      org |> Ecto.Changeset.change(customer_credits_cents: 100_000) |> Repo.update!()

      # Install Req.Test plug for the inference proxy's upstream call.
      Application.put_env(:gbrain, :inference_req_opts, plug: {Req.Test, :inference_upstream})

      # Configure a fake anthropic key so build_upstream_headers doesn't
      # bail. The Req.Test stub intercepts before the key would matter.
      prior_inference = Application.get_env(:gbrain, :inference, [])

      Application.put_env(
        :gbrain,
        :inference,
        Keyword.put(prior_inference, :anthropic_api_key, "sk-test-stub")
      )

      on_exit(fn ->
        Application.delete_env(:gbrain, :inference_req_opts)
        Application.put_env(:gbrain, :inference, prior_inference)
      end)

      :ok
    end

    test "200 from upstream → conn 200 + a usage row with extracted tokens",
         %{conn: conn, harness: harness, token: token} do
      Req.Test.stub(:inference_upstream, fn upstream_conn ->
        # Sanity: our proxy hit the expected upstream URL + auth header.
        assert {"x-api-key", "sk-test-stub"} in upstream_conn.req_headers

        body =
          Jason.encode!(%{
            "id" => "msg_test",
            "model" => "claude-haiku-4-5-20251001",
            "usage" => %{"input_tokens" => 100, "output_tokens" => 50}
          })

        upstream_conn
        |> Plug.Conn.put_resp_header("content-type", "application/json")
        |> Plug.Conn.resp(200, body)
      end)

      conn =
        conn
        |> put_req_header("x-api-key", token)
        |> put_req_header("content-type", "application/json")
        |> post(~p"/inference/anthropic/v1/messages", %{
          "model" => "claude-haiku-4-5-20251001",
          "messages" => [%{"role" => "user", "content" => "ok"}],
          "max_tokens" => 50
        })

      assert conn.status == 200

      row =
        Repo.one(
          from(u in Usage,
            where: u.harness_id == ^harness.id,
            order_by: [desc: u.inserted_at],
            limit: 1
          )
        )

      assert row.input_tokens == 100
      assert row.output_tokens == 50
      assert row.model == "claude-haiku-4-5-20251001"
      assert row.status == "ok"
    end

    test "upstream 4xx propagates status + writes usage row tagged with the status",
         %{conn: conn, harness: harness, token: token} do
      Req.Test.stub(:inference_upstream, fn upstream_conn ->
        body =
          Jason.encode!(%{
            "type" => "error",
            "error" => %{
              "type" => "invalid_request_error",
              "message" => "Your credit balance is too low"
            }
          })

        upstream_conn
        |> Plug.Conn.put_resp_header("content-type", "application/json")
        |> Plug.Conn.resp(400, body)
      end)

      conn =
        conn
        |> put_req_header("x-api-key", token)
        |> put_req_header("content-type", "application/json")
        |> post(~p"/inference/anthropic/v1/messages", %{
          "model" => "claude-haiku-4-5-20251001",
          "messages" => [%{"role" => "user", "content" => "ok"}]
        })

      # Proxy passes the 400 body straight through.
      assert conn.status == 400
      assert Jason.decode!(conn.resp_body)["error"]["message"] =~ "credit balance"

      # Usage row recorded with non-:ok status.
      row =
        Repo.one(
          from(u in Usage,
            where: u.harness_id == ^harness.id,
            order_by: [desc: u.inserted_at],
            limit: 1
          )
        )

      refute row.status == "ok"
    end

    test "upstream 401 logs an error tagged 'upstream_auth_failed' (Sentry-pageable)",
         %{conn: conn, token: token} do
      Req.Test.stub(:inference_upstream, fn upstream_conn ->
        upstream_conn
        |> Plug.Conn.put_resp_header("content-type", "application/json")
        |> Plug.Conn.resp(401, ~s({"error":{"type":"authentication_error"}}))
      end)

      log =
        ExUnit.CaptureLog.capture_log(fn ->
          conn
          |> put_req_header("x-api-key", token)
          |> put_req_header("content-type", "application/json")
          |> post(~p"/inference/anthropic/v1/messages", %{
            "model" => "claude-haiku-4-5-20251001",
            "messages" => [%{"role" => "user", "content" => "x"}]
          })
        end)

      # The "rotate your provider key" warning is the operator
      # signal — pin it so a future Logger-arg refactor doesn't
      # silently drop the Sentry tag.
      assert log =~ "stale or revoked"
      assert log =~ "Rotate via mix credentials.edit"
    end

    test "200 OK with no input_tokens logs a 'shape may have drifted' warning",
         %{conn: conn, token: token} do
      # The extractor returning nil on a 2xx means the provider
      # changed its usage shape — we'd rather see this immediately
      # than under-count spend for a month.
      Req.Test.stub(:inference_upstream, fn upstream_conn ->
        upstream_conn
        |> Plug.Conn.put_resp_header("content-type", "application/json")
        |> Plug.Conn.resp(200, ~s({"id":"msg_no_usage"}))
      end)

      log =
        ExUnit.CaptureLog.capture_log(fn ->
          conn
          |> put_req_header("x-api-key", token)
          |> put_req_header("content-type", "application/json")
          |> post(~p"/inference/anthropic/v1/messages", %{
            "model" => "claude-haiku-4-5-20251001",
            "messages" => [%{"role" => "user", "content" => "x"}]
          })
        end)

      assert log =~ "shape may have drifted"
    end

    test "upstream 5xx surfaces and is recorded",
         %{conn: conn, harness: harness, token: token} do
      Req.Test.stub(:inference_upstream, fn upstream_conn ->
        upstream_conn
        |> Plug.Conn.put_resp_header("content-type", "application/json")
        |> Plug.Conn.resp(502, ~s({"error":"bad gateway"}))
      end)

      conn =
        conn
        |> put_req_header("x-api-key", token)
        |> put_req_header("content-type", "application/json")
        |> post(~p"/inference/anthropic/v1/messages", %{
          "model" => "claude-haiku-4-5-20251001",
          "messages" => [%{"role" => "user", "content" => "ok"}]
        })

      assert conn.status == 502

      row =
        Repo.one(
          from(u in Usage,
            where: u.harness_id == ^harness.id,
            order_by: [desc: u.inserted_at],
            limit: 1
          )
        )

      assert row != nil
      refute row.status == "ok"
    end

    test "200 with no usage block still records the call (zero-cost)",
         %{conn: conn, harness: harness, token: token} do
      Req.Test.stub(:inference_upstream, fn upstream_conn ->
        body =
          Jason.encode!(%{
            "id" => "msg_empty",
            "model" => "claude-haiku-4-5-20251001"
          })

        upstream_conn
        |> Plug.Conn.put_resp_header("content-type", "application/json")
        |> Plug.Conn.resp(200, body)
      end)

      conn
      |> put_req_header("x-api-key", token)
      |> put_req_header("content-type", "application/json")
      |> post(~p"/inference/anthropic/v1/messages", %{
        "model" => "claude-haiku-4-5-20251001"
      })

      row =
        Repo.one(
          from(u in Usage,
            where: u.harness_id == ^harness.id,
            order_by: [desc: u.inserted_at],
            limit: 1
          )
        )

      assert row != nil
      assert row.cost_cents == 0
    end

    test "Anthropic upstream URL is hit, not OpenAI", %{conn: conn, token: token} do
      Req.Test.stub(:inference_upstream, fn upstream_conn ->
        # The provider path determines upstream URL.
        assert upstream_conn.host =~ "anthropic"

        upstream_conn
        |> Plug.Conn.put_resp_header("content-type", "application/json")
        |> Plug.Conn.resp(200, ~s({"usage":{"input_tokens":1,"output_tokens":1}}))
      end)

      conn =
        conn
        |> put_req_header("x-api-key", token)
        |> put_req_header("content-type", "application/json")
        |> post(~p"/inference/anthropic/v1/messages", %{
          "model" => "claude-haiku-4-5-20251001"
        })

      assert conn.status == 200
    end
  end
end
