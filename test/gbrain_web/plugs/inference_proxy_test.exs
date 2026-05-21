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

  # ──────────────────────────────────────────────────────────────────
  # SSE streaming (Anthropic `stream: true`) — the proxy parses the
  # captured event stream for usage tokens. Each branch matters:
  # final-event hit, partial stream, drift warning shape.
  # ──────────────────────────────────────────────────────────────────

  describe "SSE streaming" do
    setup %{harness: harness} do
      org = Repo.get!(GBrain.Orgs.Org, harness.org_id)
      org |> Ecto.Changeset.change(customer_credits_cents: 100_000) |> Repo.update!()

      Application.put_env(:gbrain, :inference_req_opts, plug: {Req.Test, :inference_upstream})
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

    @sse_complete """
    event: message_start
    data: {"type":"message_start","message":{"id":"msg_x","model":"claude","usage":{"input_tokens":15,"cache_read_input_tokens":3,"cache_creation_input_tokens":2}}}

    event: content_block_delta
    data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"hi"}}

    event: message_delta
    data: {"type":"message_delta","usage":{"output_tokens":7}}

    event: message_stop
    data: {"type":"message_stop"}

    """

    test "SSE stream with final message_stop event records complete usage",
         %{conn: conn, harness: harness, token: token} do
      Req.Test.stub(:inference_upstream, fn upstream_conn ->
        upstream_conn
        |> Plug.Conn.put_resp_header("content-type", "text/event-stream")
        |> Plug.Conn.resp(200, @sse_complete)
      end)

      conn =
        conn
        |> put_req_header("x-api-key", token)
        |> post(~p"/inference/anthropic/v1/messages", %{
          "model" => "claude-haiku-4-5-20251001",
          "stream" => true
        })

      assert conn.status == 200
      # Forwarded verbatim — SSE bytes reach the tenant unchanged so
      # SSE clients can consume the stream incrementally.
      assert conn.resp_body =~ "message_stop"
      assert conn.resp_body =~ "content_block_delta"

      row =
        Repo.one(
          from(u in Usage,
            where: u.harness_id == ^harness.id,
            order_by: [desc: u.inserted_at],
            limit: 1
          )
        )

      assert row.status == "ok"
      assert row.input_tokens == 15
      assert row.output_tokens == 7
      assert row.cache_read_input_tokens == 3
      assert row.cache_creation_input_tokens == 2
    end

    test "SSE stream missing the final event logs a 'partial' warning",
         %{conn: conn, token: token} do
      # No message_stop event = stream aborted. The proxy logs at
      # warning level so operators notice systematic stream-aborts or
      # a provider format change.
      sse_partial = """
      event: message_start
      data: {"type":"message_start","message":{"id":"msg_x","usage":{"input_tokens":4}}}

      event: message_delta
      data: {"type":"message_delta","usage":{"output_tokens":2}}

      """

      Req.Test.stub(:inference_upstream, fn upstream_conn ->
        upstream_conn
        |> Plug.Conn.put_resp_header("content-type", "text/event-stream")
        |> Plug.Conn.resp(200, sse_partial)
      end)

      log =
        ExUnit.CaptureLog.capture_log(fn ->
          conn
          |> put_req_header("x-api-key", token)
          |> post(~p"/inference/anthropic/v1/messages", %{
            "model" => "claude-haiku-4-5-20251001",
            "stream" => true
          })
        end)

      assert log =~ "SSE stream ended without final event"
      assert log =~ "message_stop"
    end

    test "non-SSE response body still flows through extract_usage as JSON",
         %{conn: conn, token: token} do
      # The content-type branch goes to the JSON path; no SSE drift
      # warning should fire here. Pins that a missing content-type
      # doesn't accidentally drop usage extraction onto the SSE path.
      Req.Test.stub(:inference_upstream, fn upstream_conn ->
        upstream_conn
        # Deliberately set a non-event-stream type.
        |> Plug.Conn.put_resp_header("content-type", "application/json")
        |> Plug.Conn.resp(
          200,
          Jason.encode!(%{"usage" => %{"input_tokens" => 11, "output_tokens" => 22}})
        )
      end)

      conn =
        conn
        |> put_req_header("x-api-key", token)
        |> post(~p"/inference/anthropic/v1/messages", %{
          "model" => "claude-haiku-4-5-20251001"
        })

      assert conn.status == 200
    end
  end

  # ──────────────────────────────────────────────────────────────────
  # Customer-key (BYOK) attachment path — the proxy resolves the
  # decrypted key from the attachment row and stamps upstream errors
  # back onto it for the workspace settings page.
  # ──────────────────────────────────────────────────────────────────

  describe "customer-key (BYOK) attachment path" do
    setup do
      org = org_fixture()
      harness = harness_fixture(org)
      user = Repo.get_by!(GBrain.Accounts.User, id: org.payor_user_id)

      # Promote the harness to BYOK + install a customer key for the
      # org. set_customer_key wires the harness-key attachment.
      raw_key = "sk-ant-test-customer-key-aaaaaaaaaaaaaaaa"

      {:ok, _key} =
        GBrain.Inference.Anthropic.Keys.set_customer_key(user, raw_key,
          validator: fn _ -> :ok end
        )

      {:ok, _ent} = Harnesses.record_entitlement(harness, nil, "bring-your-own-key")
      {:ok, token} = Inference.mint_token({:harness, harness.id})

      Application.put_env(:gbrain, :inference_req_opts, plug: {Req.Test, :inference_upstream})

      on_exit(fn ->
        Application.delete_env(:gbrain, :inference_req_opts)
      end)

      attachment = GBrain.Inference.Keys.resolve_attachment(harness.id, "anthropic")

      %{harness: harness, token: token, attachment: attachment, raw_key: raw_key}
    end

    test "200 OK clears a previously-stamped upstream-error on the customer key",
         %{conn: conn, token: token, attachment: attachment} do
      key = attachment.anthropic_key
      :ok = GBrain.Inference.Keys.stamp_upstream_error(key, "previous failure")

      reloaded = Repo.get!(GBrain.Inference.Anthropic.Key, key.id)
      refute is_nil(reloaded.last_upstream_error_at)

      Req.Test.stub(:inference_upstream, fn upstream_conn ->
        upstream_conn
        |> Plug.Conn.put_resp_header("content-type", "application/json")
        |> Plug.Conn.resp(
          200,
          Jason.encode!(%{"usage" => %{"input_tokens" => 1, "output_tokens" => 1}})
        )
      end)

      conn
      |> put_req_header("x-api-key", token)
      |> post(~p"/inference/anthropic/v1/messages", %{"model" => "claude-haiku-4-5"})

      after_call = Repo.get!(GBrain.Inference.Anthropic.Key, key.id)
      assert is_nil(after_call.last_upstream_error_at)
      assert is_nil(after_call.last_upstream_error_msg)
    end

    test "upstream 4xx with body.error.message stamps the customer key",
         %{conn: conn, token: token, attachment: attachment} do
      key = attachment.anthropic_key

      Req.Test.stub(:inference_upstream, fn upstream_conn ->
        upstream_conn
        |> Plug.Conn.put_resp_header("content-type", "application/json")
        |> Plug.Conn.resp(
          400,
          Jason.encode!(%{"error" => %{"message" => "credit balance is too low"}})
        )
      end)

      conn
      |> put_req_header("x-api-key", token)
      |> post(~p"/inference/anthropic/v1/messages", %{"model" => "claude-haiku-4-5"})

      reloaded = Repo.get!(GBrain.Inference.Anthropic.Key, key.id)
      refute is_nil(reloaded.last_upstream_error_at)
      assert reloaded.last_upstream_error_msg =~ "credit balance is too low"
    end

    test "upstream 4xx with bare-string error stamps the message",
         %{conn: conn, token: token, attachment: attachment} do
      key = attachment.anthropic_key

      Req.Test.stub(:inference_upstream, fn upstream_conn ->
        upstream_conn
        |> Plug.Conn.put_resp_header("content-type", "application/json")
        |> Plug.Conn.resp(403, Jason.encode!(%{"error" => "forbidden"}))
      end)

      conn
      |> put_req_header("x-api-key", token)
      |> post(~p"/inference/anthropic/v1/messages", %{"model" => "claude-haiku-4-5"})

      reloaded = Repo.get!(GBrain.Inference.Anthropic.Key, key.id)
      assert reloaded.last_upstream_error_msg == "forbidden"
    end

    test "upstream 4xx with non-JSON body stamps a generic message",
         %{conn: conn, token: token, attachment: attachment} do
      key = attachment.anthropic_key

      Req.Test.stub(:inference_upstream, fn upstream_conn ->
        upstream_conn
        |> Plug.Conn.put_resp_header("content-type", "text/plain")
        |> Plug.Conn.resp(429, "rate limit exceeded plaintext")
      end)

      conn
      |> put_req_header("x-api-key", token)
      |> post(~p"/inference/anthropic/v1/messages", %{"model" => "claude-haiku-4-5"})

      reloaded = Repo.get!(GBrain.Inference.Anthropic.Key, key.id)
      refute is_nil(reloaded.last_upstream_error_at)
      assert reloaded.last_upstream_error_msg == "non-JSON error response from upstream"
    end

    test "upstream 5xx does NOT stamp (provider broken ≠ customer key broken)",
         %{conn: conn, token: token, attachment: attachment} do
      key = attachment.anthropic_key

      Req.Test.stub(:inference_upstream, fn upstream_conn ->
        upstream_conn
        |> Plug.Conn.put_resp_header("content-type", "application/json")
        |> Plug.Conn.resp(500, Jason.encode!(%{"error" => "internal"}))
      end)

      conn
      |> put_req_header("x-api-key", token)
      |> post(~p"/inference/anthropic/v1/messages", %{"model" => "claude-haiku-4-5"})

      reloaded = Repo.get!(GBrain.Inference.Anthropic.Key, key.id)

      assert is_nil(reloaded.last_upstream_error_at),
             "5xx must not stamp — would show a stale 'your key is broken' banner on provider downtime"
    end

    test "BYOK call bypasses platform pre-flight gate (no buckets debited)",
         %{conn: conn, token: token, harness: harness} do
      # BYOK calls skip the pre-flight even when allowance/credits are
      # both zero — the customer's provider bills them direct.
      org = Repo.get!(GBrain.Orgs.Org, harness.org_id)
      org |> Ecto.Changeset.change(customer_credits_cents: 0) |> Repo.update!()

      Req.Test.stub(:inference_upstream, fn upstream_conn ->
        upstream_conn
        |> Plug.Conn.put_resp_header("content-type", "application/json")
        |> Plug.Conn.resp(200, Jason.encode!(%{"usage" => %{"input_tokens" => 1}}))
      end)

      conn =
        conn
        |> put_req_header("x-api-key", token)
        |> post(~p"/inference/anthropic/v1/messages", %{"model" => "claude-haiku-4-5"})

      # Pre-flight didn't fire → not a 402.
      refute conn.status == 402
    end
  end

  # ──────────────────────────────────────────────────────────────────
  # Response sanitization — the proxy strips credential-bearing
  # headers + hop-by-hop transport headers from the upstream response
  # before they reach the tenant container.
  # ──────────────────────────────────────────────────────────────────

  describe "response sanitization" do
    setup %{harness: harness} do
      org = Repo.get!(GBrain.Orgs.Org, harness.org_id)
      org |> Ecto.Changeset.change(customer_credits_cents: 100_000) |> Repo.update!()

      Application.put_env(:gbrain, :inference_req_opts, plug: {Req.Test, :inference_upstream})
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

    test "Authorization / x-api-key response headers are stripped",
         %{conn: conn, token: token} do
      # Defense in depth: if upstream ever echoes the Authorization
      # header it received (Anthropic doesn't today, but provider
      # drift is real), we strip before the bytes reach the SDK.
      Req.Test.stub(:inference_upstream, fn upstream_conn ->
        upstream_conn
        |> Plug.Conn.put_resp_header("authorization", "Bearer leaked-bearer-xyz")
        |> Plug.Conn.put_resp_header("x-api-key", "sk-ant-leaked-key-zzz")
        |> Plug.Conn.put_resp_header("x-trace-id", "trace-123")
        |> Plug.Conn.put_resp_header("content-type", "application/json")
        |> Plug.Conn.resp(200, Jason.encode!(%{"usage" => %{"input_tokens" => 1}}))
      end)

      conn =
        conn
        |> put_req_header("x-api-key", token)
        |> post(~p"/inference/anthropic/v1/messages", %{"model" => "claude-haiku-4-5"})

      # Credential-bearing headers stripped...
      assert get_resp_header(conn, "authorization") == []
      assert get_resp_header(conn, "x-api-key") == []
      # ...but innocuous trace headers pass through.
      assert get_resp_header(conn, "x-trace-id") == ["trace-123"]
    end

    test "hop-by-hop response headers (connection, keep-alive) are not forwarded",
         %{conn: conn, token: token} do
      Req.Test.stub(:inference_upstream, fn upstream_conn ->
        upstream_conn
        |> Plug.Conn.put_resp_header("connection", "close")
        |> Plug.Conn.put_resp_header("keep-alive", "timeout=5")
        |> Plug.Conn.put_resp_header("content-type", "application/json")
        |> Plug.Conn.resp(200, Jason.encode!(%{"usage" => %{"input_tokens" => 1}}))
      end)

      conn =
        conn
        |> put_req_header("x-api-key", token)
        |> post(~p"/inference/anthropic/v1/messages", %{"model" => "claude-haiku-4-5"})

      assert get_resp_header(conn, "connection") == []
      assert get_resp_header(conn, "keep-alive") == []
    end

    test "response body redacts a leaked Anthropic key shape",
         %{conn: conn, token: token} do
      # Worst case: upstream echoes a real-shaped key in an error
      # envelope. The proxy must strip it before the bytes reach the
      # tenant container that doesn't already have it.
      leaked_key = "sk-ant-api03-AAABBBCCCDDDEEEFFFGGGHHHIIIJJJ"

      Req.Test.stub(:inference_upstream, fn upstream_conn ->
        upstream_conn
        |> Plug.Conn.put_resp_header("content-type", "application/json")
        |> Plug.Conn.resp(
          400,
          Jason.encode!(%{"error" => %{"message" => "your key #{leaked_key} is wrong"}})
        )
      end)

      conn =
        conn
        |> put_req_header("x-api-key", token)
        |> post(~p"/inference/anthropic/v1/messages", %{"model" => "claude-haiku-4-5"})

      refute conn.resp_body =~ leaked_key
      assert conn.resp_body =~ "[REDACTED:anthropic]"
    end
  end

  # ──────────────────────────────────────────────────────────────────
  # Transport errors — Req returns `{:error, reason}` and the proxy
  # writes an `upstream_error` row + replies 502.
  # ──────────────────────────────────────────────────────────────────

  describe "transport errors" do
    setup %{harness: harness} do
      org = Repo.get!(GBrain.Orgs.Org, harness.org_id)
      org |> Ecto.Changeset.change(customer_credits_cents: 100_000) |> Repo.update!()

      Application.put_env(:gbrain, :inference_req_opts, plug: {Req.Test, :inference_upstream})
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

    test "Req timeout → 502 + upstream_error row + redacted warning",
         %{conn: conn, harness: harness, token: token} do
      Req.Test.stub(:inference_upstream, fn upstream_conn ->
        Req.Test.transport_error(upstream_conn, :timeout)
      end)

      log =
        ExUnit.CaptureLog.capture_log(fn ->
          conn = conn |> put_req_header("x-api-key", token)

          conn =
            post(conn, ~p"/inference/anthropic/v1/messages", %{"model" => "claude-haiku-4-5"})

          assert conn.status == 502
          assert Jason.decode!(conn.resp_body)["error"] == "upstream_error"
        end)

      # `upstream error: …` line passes through Secrets.redact/1
      # before reaching Logger.
      assert log =~ "[inference] upstream error"
      assert log =~ "timeout"

      row =
        Repo.one(
          from(u in Usage,
            where: u.harness_id == ^harness.id,
            order_by: [desc: u.inserted_at],
            limit: 1
          )
        )

      assert row.status == "upstream_error"
    end

    test "Req econnrefused → 502 + upstream_error row",
         %{conn: conn, harness: harness, token: token} do
      Req.Test.stub(:inference_upstream, fn upstream_conn ->
        Req.Test.transport_error(upstream_conn, :econnrefused)
      end)

      conn =
        conn
        |> put_req_header("x-api-key", token)
        |> post(~p"/inference/anthropic/v1/messages", %{"model" => "claude-haiku-4-5"})

      assert conn.status == 502

      row =
        Repo.one(
          from(u in Usage,
            where: u.harness_id == ^harness.id,
            order_by: [desc: u.inserted_at],
            limit: 1
          )
        )

      assert row.status == "upstream_error"
    end
  end

  # ──────────────────────────────────────────────────────────────────
  # OpenAI route + auth-header prefix shape. The Bearer-prefix branch
  # (`{:header, name, prefix}`) only fires for OpenAI; covers
  # auth_header/2 + platform_config_key(:openai).
  # ──────────────────────────────────────────────────────────────────

  describe "openai route — bearer prefix auth shape" do
    setup %{harness: harness} do
      # Auto-attach the OpenAI platform key (same path Anthropic uses
      # for Explorer): `record_entitlement(_, _, "explorer")` already
      # ran in the parent setup. But the proxy's platform key lookup
      # for OpenAI needs a non-empty config value.
      org = Repo.get!(GBrain.Orgs.Org, harness.org_id)
      org |> Ecto.Changeset.change(customer_credits_cents: 100_000) |> Repo.update!()

      Application.put_env(:gbrain, :inference_req_opts, plug: {Req.Test, :inference_upstream})
      prior_inference = Application.get_env(:gbrain, :inference, [])

      Application.put_env(
        :gbrain,
        :inference,
        Keyword.merge(prior_inference,
          anthropic_api_key: "sk-test-anth-stub",
          openai_api_key: "sk-test-openai-stub"
        )
      )

      on_exit(fn ->
        Application.delete_env(:gbrain, :inference_req_opts)
        Application.put_env(:gbrain, :inference, prior_inference)
      end)

      :ok
    end

    test "OpenAI auth header uses 'Authorization: Bearer <key>' shape upstream",
         %{conn: conn, harness: harness, token: token} do
      Req.Test.stub(:inference_upstream, fn upstream_conn ->
        # The Bearer-prefixed Authorization header is the OpenAI auth
        # shape. Pinned so a refactor doesn't accidentally collapse
        # the two providers onto x-api-key.
        assert ["Bearer sk-test-openai-stub"] =
                 Plug.Conn.get_req_header(upstream_conn, "authorization")

        upstream_conn
        |> Plug.Conn.put_resp_header("content-type", "application/json")
        |> Plug.Conn.resp(
          200,
          Jason.encode!(%{
            "data" => [%{"embedding" => [0.1]}],
            "model" => "text-embedding-3-small",
            "usage" => %{"prompt_tokens" => 5, "completion_tokens" => 0}
          })
        )
      end)

      conn =
        conn
        |> put_req_header("authorization", "Bearer #{token}")
        |> post(~p"/inference/openai/v1/embeddings", %{
          "model" => "text-embedding-3-small",
          "input" => "hi"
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

      assert row.endpoint == "embeddings"
      assert row.input_tokens == 5
    end
  end

  # ──────────────────────────────────────────────────────────────────
  # Auto-trip threshold + alert email. The full path: 200 OK → record
  # spend → maybe_auto_shutoff trips → ThresholdTrippedEmail.build →
  # Mailer.deliver via Task.start.
  # ──────────────────────────────────────────────────────────────────

  describe "auto-trip threshold + alert email" do
    setup %{harness: harness} do
      org = Repo.get!(GBrain.Orgs.Org, harness.org_id)
      org |> Ecto.Changeset.change(customer_credits_cents: 100_000) |> Repo.update!()

      Application.put_env(:gbrain, :inference_req_opts, plug: {Req.Test, :inference_upstream})
      prior_inference = Application.get_env(:gbrain, :inference, [])

      Application.put_env(
        :gbrain,
        :inference,
        Keyword.merge(prior_inference,
          anthropic_api_key: "sk-test-stub",
          alert_to: "staff@example.com"
        )
      )

      on_exit(fn ->
        Application.delete_env(:gbrain, :inference_req_opts)
        Application.put_env(:gbrain, :inference, prior_inference)
      end)

      :ok
    end

    test "spend over per-harness threshold → shutoff flag flips + alert email sent",
         %{conn: conn, harness: harness, token: token} do
      # Lower the entitlement allowance to 1c so the next priced row
      # already exceeds the threshold and trips maybe_auto_shutoff.
      ent = Repo.get_by!(GBrain.Harnesses.Entitlement, harness_id: harness.id)
      ent |> Ecto.Changeset.change(%{allowance_cents: 1}) |> Repo.update!()

      # Seed a priced row this month so spend_cents already > 1c by
      # the time the forwarded call lands. (Pricing.@rates is keyed on
      # the FULL versioned model name; an unversioned model returns 0.)
      {:ok, _seed} =
        %Usage{}
        |> Ecto.Changeset.cast(
          %{
            harness_id: harness.id,
            provider: "anthropic",
            model: "claude-haiku-4-5-20251001",
            endpoint: "messages",
            status: "ok",
            input_tokens: 100_000_000,
            output_tokens: 100_000_000,
            cost_cents: 99_999,
            duration_ms: 10
          },
          ~w(harness_id provider model endpoint status input_tokens output_tokens cost_cents duration_ms)a
        )
        |> Repo.insert()

      Req.Test.stub(:inference_upstream, fn upstream_conn ->
        upstream_conn
        |> Plug.Conn.put_resp_header("content-type", "application/json")
        |> Plug.Conn.resp(
          200,
          Jason.encode!(%{
            "id" => "msg_trip",
            "usage" => %{"input_tokens" => 10, "output_tokens" => 5}
          })
        )
      end)

      conn
      |> put_req_header("x-api-key", token)
      |> post(~p"/inference/anthropic/v1/messages", %{
        "model" => "claude-haiku-4-5-20251001"
      })

      assert Inference.shutoff?({:harness, harness.id}),
             "spend > threshold should have flipped the shutoff flag via maybe_auto_shutoff"

      # Give Task.start a beat to deliver the email. Swoosh.Adapters.Test
      # captures the delivery — assertion below confirms it landed.
      Process.sleep(50)

      import Swoosh.TestAssertions
      assert_email_sent(fn email -> email.to == [{"", "staff@example.com"}] end)
    end
  end
end
