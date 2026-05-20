defmodule GBrainWeb.Plugs.InferenceProxy.ThreatTest do
  @moduledoc """
  Pinned threat-model regressions for the inference proxy. Each test
  here corresponds to a row in the threat-model table in
  `~/.claude/plans/cheerful-beaming-taco.md`. If one of these breaks,
  the proxy has lost a load-bearing safety property — investigate
  before merging.
  """
  use GBrainWeb.ConnCase, async: false

  import GBrain.TestHelpers
  import ExUnit.CaptureLog
  import Ecto.Query

  alias GBrain.Inference
  alias GBrain.Harnesses.Entitlement, as: HarnessEntitlement
  alias GBrain.Repo

  setup do
    org = org_fixture()
    harness = harness_fixture(org)
    {:ok, _ent} = HarnessEntitlement.changeset(%{harness_id: harness.id}) |> Repo.insert()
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
         %{conn: conn, harness: _harness, token: token} do
      other_org = org_fixture()
      other_harness = harness_fixture(other_org)

      {:ok, _other_ent} =
        HarnessEntitlement.changeset(%{harness_id: other_harness.id}) |> Repo.insert()

      :ok = Inference.shutoff({:harness, other_harness.id}, "they're naughty")

      # Try to spoof the consumer id via various headers. Should be
      # ignored — we identify by token only, so this harness is NOT
      # mistakenly gated against `other_harness`'s shutoff.
      conn =
        conn
        |> put_req_header("x-api-key", token)
        |> put_req_header("x-consumer-id", "#{other_harness.id}")
        |> put_req_header("x-harness-id", "#{other_harness.id}")
        |> put_req_header("x-tier", "premium")
        |> post(~p"/inference/anthropic/v1/messages", %{"model" => "claude-haiku-4-5"})

      # If we'd accepted the spoof and gated against other_harness's
      # shutoff, we'd see 429. We expect anything BUT 429 (status comes
      # from the real consumer's check; other_harness's shutoff is
      # irrelevant).
      refute conn.status == 429
    end

    test "query-string-based token is rejected (header-only auth)", %{conn: conn, token: token} do
      # The plug only reads x-api-key and Authorization headers. A token
      # passed via the query string must not authenticate.
      conn =
        conn
        |> post(~p"/inference/anthropic/v1/messages?api_key=#{token}", %{
          "model" => "claude-haiku-4-5"
        })

      assert conn.status == 401
    end
  end

  describe "billing-bucket authorization" do
    # Pinned regression: a BYOK harness (plan with `inference.customer_key: true`)
    # without a customer key attached must NOT fall through to the
    # platform key. Before this gate, the proxy silently billed the
    # platform allowance for every BYOK call where no key was on file
    # — gratis-link customers ate gbrain's Anthropic / OpenAI bill.

    test "BYOK harness with no customer key is refused (no platform fallback)",
         %{conn: conn, harness: harness, token: token} do
      # Promote the default entitlement (created by setup with no
      # plan_id) to the BYOK plan. The harness has no customer_key
      # attached because we never called `Inference.Keys.set_customer_key`
      # on this org.
      {:ok, _} = GBrain.Harnesses.record_entitlement(harness, nil, "bring-your-own-key")

      conn =
        conn
        |> put_req_header("x-api-key", token)
        |> post(~p"/inference/anthropic/v1/messages", %{"model" => "claude-haiku-4-5"})

      # 402 — the brain has no key. The proxy MUST NOT have proceeded
      # to upstream (which would have used the platform Anthropic key).
      assert conn.status == 402

      body = Jason.decode!(conn.resp_body)
      assert body["error"] == "byok_missing_customer_key"
      assert body["message"] =~ "Bring Your Own Key"
      assert body["message"] =~ "/workspace/harnesses/#{harness.id}/setup-key"
    end

    test "no usage row is recorded when the BYOK gate refuses",
         %{conn: conn, harness: harness, token: token} do
      # Refusal MUST be free: no platform debit, no DB write for usage.
      # Otherwise the org's allowance still bleeds the cost of being
      # rejected.
      {:ok, _} = GBrain.Harnesses.record_entitlement(harness, nil, "bring-your-own-key")

      conn
      |> put_req_header("x-api-key", token)
      |> post(~p"/inference/anthropic/v1/messages", %{"model" => "claude-haiku-4-5"})

      count =
        Repo.aggregate(
          from(u in GBrain.Inference.Usage, where: u.harness_id == ^harness.id),
          :count
        )

      assert count == 0
    end

    test "platform-plan harness (Explorer) is NOT refused by the BYOK gate",
         %{conn: conn, harness: harness, token: token} do
      # Inverse safety: an Explorer brain (not BYOK) without a customer
      # key must continue to be allowed past the BYOK gate — that gate
      # only fires when the plan explicitly opted into BYOK. Whatever
      # happens to the request afterward (upstream forwarding, etc.) is
      # a separate concern.
      {:ok, _} = GBrain.Harnesses.record_entitlement(harness, "sub_explorer", "explorer")

      conn =
        conn
        |> put_req_header("x-api-key", token)
        |> post(~p"/inference/anthropic/v1/messages", %{"model" => "claude-haiku-4-5"})

      body = Jason.decode!(conn.resp_body)
      refute body["error"] == "byok_missing_customer_key"
    end
  end
end
