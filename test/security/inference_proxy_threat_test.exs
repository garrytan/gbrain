defmodule GBrainWeb.Plugs.InferenceProxy.ThreatTest do
  @moduledoc """
  Pinned threat-model regressions for the inference proxy.
  See docs/authorization-policies.md.
  """
  use GBrainWeb.ConnCase, async: false

  import GBrain.TestHelpers
  import ExUnit.CaptureLog
  import Ecto.Query

  alias GBrain.Inference
  alias GBrain.Harnesses
  alias GBrain.Repo

  setup do
    org = org_fixture()
    harness = harness_fixture(org)
    # Default test setup gives the harness a platform attachment so
    # bytes flow past the authorization gate. Tests that need BYOK
    # / unattached harnesses override with their own record_entitlement
    # call.
    {:ok, _ent} = Harnesses.record_entitlement(harness, "sub_test_threat", "explorer")
    {:ok, token} = Inference.mint_token({:harness, harness.id})

    %{harness: harness, token: token}
  end

  describe "credential redaction" do
    test "auth failures never log the presented token", %{conn: conn} do
      bad_token = "gbi_attacker_attempt_to_leak_in_logs_xyz123"

      log =
        capture_log(fn ->
          conn
          |> put_req_header("x-api-key", bad_token)
          |> post(~p"/inference/anthropic/v1/messages", %{"model" => "claude-haiku-4-5"})
        end)

      refute log =~ bad_token,
             "the rejected token leaked into a log line — redact before logging"
    end

    test "auth failures never log the rejected Authorization header", %{conn: conn} do
      bad_token = "gbi_attacker_bearer_attempt_uvw456"

      log =
        capture_log(fn ->
          conn
          |> put_req_header("authorization", "Bearer #{bad_token}")
          |> post(~p"/inference/anthropic/v1/messages", %{"model" => "claude-haiku-4-5"})
        end)

      refute log =~ bad_token
    end
  end

  describe "no body content reaches logs" do
    test "request body (prompts/customer content) is not logged", %{conn: conn, token: token} do
      sensitive_prompt = "MY_DEEPEST_SECRET_PROMPT_a8d92b"

      log =
        capture_log(fn ->
          conn
          |> put_req_header("x-api-key", token)
          |> post(~p"/inference/anthropic/v1/messages", %{
            "model" => "claude-haiku-4-5",
            "messages" => [%{"role" => "user", "content" => sensitive_prompt}]
          })
        end)

      refute log =~ sensitive_prompt,
             "request body content leaked into Logger — proxy must redact prompts"
    end
  end

  describe "cross-consumer / cross-direction protections" do
    test "consumer identity is derived from token, not from any client-supplied header",
         %{conn: conn, token: token} do
      other_org = org_fixture()
      other_harness = harness_fixture(other_org)
      {:ok, _} = Harnesses.record_entitlement(other_harness, "sub_other", "explorer")
      :ok = Inference.shutoff({:harness, other_harness.id}, "they're naughty")

      conn =
        conn
        |> put_req_header("x-api-key", token)
        |> put_req_header("x-consumer-id", "#{other_harness.id}")
        |> put_req_header("x-harness-id", "#{other_harness.id}")
        |> put_req_header("x-tier", "premium")
        |> post(~p"/inference/anthropic/v1/messages", %{"model" => "claude-haiku-4-5"})

      refute conn.status == 429
    end

    test "query-string-based token is rejected (header-only auth)", %{conn: conn, token: token} do
      conn =
        conn
        |> post(~p"/inference/anthropic/v1/messages?api_key=#{token}", %{
          "model" => "claude-haiku-4-5"
        })

      assert conn.status == 401
    end
  end

  describe "attachment-based authorization" do
    # Pinned regression: a BYOK harness (plan with `inference.customer_key: true`)
    # without a customer key on file has no attachment row — the proxy
    # MUST refuse with 402, NOT fall through to the platform key.

    test "BYOK harness with no customer key is refused (no platform fallback)",
         %{conn: conn} do
      # Build a BYOK harness; do NOT add a customer key. record_entitlement
      # inserts no attachment row in this state — wizard handles it later.
      byok_org = org_fixture()
      byok_harness = harness_fixture(byok_org)
      {:ok, _} = Harnesses.record_entitlement(byok_harness, nil, "bring-your-own-key")
      {:ok, byok_token} = Inference.mint_token({:harness, byok_harness.id})

      conn =
        conn
        |> put_req_header("x-api-key", byok_token)
        |> post(~p"/inference/anthropic/v1/messages", %{"model" => "claude-haiku-4-5"})

      assert conn.status == 402
      body = Jason.decode!(conn.resp_body)
      assert body["error"] == "byok_missing_customer_key"
      assert body["message"] =~ "Bring Your Own Key"
      assert body["message"] =~ "/workspace/harnesses/#{byok_harness.id}/setup-key"
    end

    test "no usage row is recorded when the gate refuses", %{conn: conn} do
      byok_org = org_fixture()
      byok_harness = harness_fixture(byok_org)
      {:ok, _} = Harnesses.record_entitlement(byok_harness, nil, "bring-your-own-key")
      {:ok, byok_token} = Inference.mint_token({:harness, byok_harness.id})

      conn
      |> put_req_header("x-api-key", byok_token)
      |> post(~p"/inference/anthropic/v1/messages", %{"model" => "claude-haiku-4-5"})

      count =
        Repo.aggregate(
          from(u in GBrain.Inference.Usage, where: u.harness_id == ^byok_harness.id),
          :count
        )

      assert count == 0
    end

    test "platform-plan (Explorer) harness with attachment is NOT refused by the gate",
         %{conn: conn, token: token} do
      # Setup gives the default harness a :platform attachment via
      # record_entitlement → resolve_attachment returns a row → authz passes.
      conn =
        conn
        |> put_req_header("x-api-key", token)
        |> post(~p"/inference/anthropic/v1/messages", %{"model" => "claude-haiku-4-5"})

      body = Jason.decode!(conn.resp_body)
      refute body["error"] == "byok_missing_customer_key"
      refute body["error"] == "inference_unattached"
    end
  end
end
