defmodule GBrainWeb.Plugs.InferenceProxyTest do
  @moduledoc """
  Auth + cap bailout tests for the outbound inference proxy. These
  paths bail before any upstream HTTP call, so no Bypass / Req mock
  surface is needed. The happy path (real upstream forwarding) is
  verified during the staging smoke test (see docs/healthcheck.md →
  boot timeline).
  """
  use GBrainWeb.ConnCase, async: false

  import GBrain.TestHelpers
  import Ecto.Query

  alias GBrain.Inference
  alias GBrain.Inference.Usage
  alias GBrain.Memories.Entitlement, as: MemoryEntitlement
  alias GBrain.Repo

  setup do
    org = org_fixture()
    memory = memory_fixture(org)
    {:ok, _ent} = MemoryEntitlement.changeset(%{memory_id: memory.id}) |> Repo.insert()
    {:ok, token} = Inference.mint_token({:memory, memory.id})

    %{memory: memory, token: token}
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

    test "revoked token → 401", %{conn: conn, memory: memory, token: token} do
      :ok = Inference.revoke_token({:memory, memory.id})

      conn =
        conn
        |> put_req_header("x-api-key", token)
        |> post(~p"/inference/anthropic/v1/messages", %{"model" => "claude-haiku-4-5"})

      assert conn.status == 401
    end
  end

  describe "cap + shutoff bailouts" do
    test "shutoff → 429 + a usage row tagged shutoff", %{
      conn: conn,
      memory: memory,
      token: token
    } do
      :ok = Inference.shutoff({:memory, memory.id}, "smoke test")

      conn =
        conn
        |> put_req_header("x-api-key", token)
        |> post(~p"/inference/anthropic/v1/messages", %{"model" => "claude-haiku-4-5"})

      assert conn.status == 429
      assert Jason.decode!(conn.resp_body)["error"] == "inference_shutoff"

      row =
        Repo.one(
          from(u in Usage,
            where: u.consumer_type == "memory" and u.consumer_id == ^memory.id,
            order_by: [desc: u.inserted_at],
            limit: 1
          )
        )

      assert row.status == "shutoff"
    end

    test "over monthly cap → 429 + a usage row tagged capped", %{
      conn: conn,
      memory: memory,
      token: token
    } do
      :ok = Inference.set_monthly_cap({:memory, memory.id}, 100)

      # Seed a $2.00 historical call so we're already over the $1.00 cap.
      {:ok, _} =
        %GBrain.Inference.Pricing{}
        |> GBrain.Inference.Pricing.changeset(%{
          provider: "anthropic",
          model: "claude-haiku-4-5",
          valid_from: ~D[2026-01-01],
          input_cents_per_million: 100,
          output_cents_per_million: 500
        })
        |> Repo.insert()

      {:ok, _} =
        Inference.record_call({:memory, memory.id}, %{
          provider: "anthropic",
          model: "claude-haiku-4-5",
          endpoint: "messages",
          duration_ms: 250,
          status: "ok",
          input_tokens: 2_000_000,
          output_tokens: 0
        })

      conn =
        conn
        |> put_req_header("x-api-key", token)
        |> post(~p"/inference/anthropic/v1/messages", %{"model" => "claude-haiku-4-5"})

      assert conn.status == 429
      assert Jason.decode!(conn.resp_body)["error"] == "inference_cap_exceeded"

      capped =
        Repo.one(
          from(u in Usage,
            where: u.consumer_type == "memory" and u.consumer_id == ^memory.id,
            where: u.status == "capped",
            limit: 1
          )
        )

      refute capped == nil
    end
  end

  # Rotation-window auth acceptance is covered at the context level in
  # GBrain.InferenceTest — the plug-level path is the same `find_consumer_by_token`
  # call, so we don't double-test it here (and we'd have to either
  # stub Req or hit api.anthropic.com to assert anything past the auth
  # gate). Happy-path upstream forwarding gets verified during the
  # staging smoke test (see docs/healthcheck.md → boot timeline).
end
