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

  alias GBrain.Inference
  alias GBrain.Memories.Entitlement, as: MemoryEntitlement
  alias GBrain.Repo

  setup do
    org = org_fixture()
    memory = memory_fixture(org)
    {:ok, _ent} = MemoryEntitlement.changeset(%{memory_id: memory.id}) |> Repo.insert()
    {:ok, token} = Inference.mint_token({:memory, memory.id})

    %{memory: memory, token: token}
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
         %{conn: conn, memory: memory, token: token} do
      other_org = org_fixture()
      other_memory = memory_fixture(other_org)

      {:ok, _other_ent} =
        MemoryEntitlement.changeset(%{memory_id: other_memory.id}) |> Repo.insert()

      :ok = Inference.shutoff({:memory, other_memory.id}, "they're naughty")

      # Try to spoof the consumer id via various headers. Should be
      # ignored — we identify by token only, so this brain (memory)
      # makes a call and is NOT mistakenly counted against `other_memory`.
      :ok = Inference.set_monthly_cap({:memory, memory.id}, 1_000_000)

      conn =
        conn
        |> put_req_header("x-api-key", token)
        |> put_req_header("x-consumer-id", "#{other_memory.id}")
        |> put_req_header("x-brain-id", "#{other_memory.id}")
        |> put_req_header("x-tier", "premium")
        |> post(~p"/inference/anthropic/v1/messages", %{"model" => "claude-haiku-4-5"})

      # If we'd accepted the spoof and gated against other_memory's
      # shutoff, we'd see 429. We expect anything BUT 429 (status comes
      # from the real consumer's check; other_memory's shutoff is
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
end
