defmodule GBrain.InferenceTest do
  use GBrain.DataCase, async: true

  alias GBrain.Inference
  alias GBrain.Inference.{Pricing, Usage}
  alias GBrain.Repo
  alias GBrain.Memories.Memory
  alias GBrain.Memories.Entitlement, as: MemoryEntitlement
  alias GBrain.Harnesses.Entitlement, as: HarnessEntitlement

  import GBrain.TestHelpers

  setup do
    org = org_fixture()
    memory = memory_fixture(org)

    {:ok, mem_ent} =
      MemoryEntitlement.changeset(%{memory_id: memory.id}) |> Repo.insert()

    harness = harness_fixture(org)

    {:ok, harn_ent} =
      HarnessEntitlement.changeset(%{harness_id: harness.id}) |> Repo.insert()

    {:ok, memory: memory, harness: harness, mem_ent: mem_ent, harn_ent: harn_ent}
  end

  describe "mint_token/1" do
    test "issues a unique token, persists only the hash, returns plaintext once", %{memory: m} do
      {:ok, token} = Inference.mint_token({:memory, m.id})

      assert is_binary(token)
      assert String.starts_with?(token, "gbi_")

      reloaded = Repo.get!(Memory, m.id)
      assert reloaded.inference_token_hash == :crypto.hash(:sha256, token)
    end

    test "different consumers get different tokens", %{memory: m, harness: h} do
      {:ok, m_token} = Inference.mint_token({:memory, m.id})
      {:ok, h_token} = Inference.mint_token({:harness, h.id})

      assert m_token != h_token
    end

    test "re-minting replaces the existing token", %{memory: m} do
      {:ok, t1} = Inference.mint_token({:memory, m.id})
      {:ok, t2} = Inference.mint_token({:memory, m.id})

      assert t1 != t2
      assert Inference.find_consumer_by_token(t1) == nil
      assert Inference.find_consumer_by_token(t2) == {:memory, m.id}
    end
  end

  describe "ensure_token/1 — idempotent variant for provisioning" do
    test "mints on first call, returns the same plaintext on subsequent calls", %{memory: m} do
      {:ok, t1} = Inference.ensure_token({:memory, m.id})
      {:ok, t2} = Inference.ensure_token({:memory, m.id})
      {:ok, t3} = Inference.ensure_token({:memory, m.id})

      assert t1 == t2
      assert t2 == t3
      assert Inference.find_consumer_by_token(t1) == {:memory, m.id}
    end

    test "if the row has no token, it mints; with one, it returns existing", %{
      memory: m,
      harness: h
    } do
      # Memory: no token yet → mint.
      {:ok, m_token} = Inference.ensure_token({:memory, m.id})
      assert Inference.find_consumer_by_token(m_token) == {:memory, m.id}

      # Harness: same story, separate token.
      {:ok, h_token} = Inference.ensure_token({:harness, h.id})
      assert Inference.find_consumer_by_token(h_token) == {:harness, h.id}
      assert m_token != h_token
    end
  end

  describe "find_consumer_by_token/1" do
    test "returns nil for unknown tokens", _ do
      assert Inference.find_consumer_by_token("gbi_does-not-exist") == nil
      assert Inference.find_consumer_by_token("") == nil
    end

    test "returns the consumer for the current token", %{memory: m, harness: h} do
      {:ok, m_token} = Inference.mint_token({:memory, m.id})
      {:ok, h_token} = Inference.mint_token({:harness, h.id})

      assert Inference.find_consumer_by_token(m_token) == {:memory, m.id}
      assert Inference.find_consumer_by_token(h_token) == {:harness, h.id}
    end

    test "accepts the previous token within the rotation window", %{memory: m} do
      {:ok, old} = Inference.mint_token({:memory, m.id})
      {:ok, new} = Inference.rotate_token({:memory, m.id})

      assert Inference.find_consumer_by_token(old) == {:memory, m.id}
      assert Inference.find_consumer_by_token(new) == {:memory, m.id}
      assert old != new
    end

    test "rejects the previous token after expiry", %{memory: m} do
      {:ok, old} = Inference.mint_token({:memory, m.id})
      {:ok, _new} = Inference.rotate_token({:memory, m.id})

      # Force the previous-token expiry into the past.
      Repo.get!(Memory, m.id)
      |> Ecto.Changeset.change(%{
        previous_inference_token_expires_at: DateTime.add(DateTime.utc_now(), -60, :second)
      })
      |> Repo.update!()

      assert Inference.find_consumer_by_token(old) == nil
    end
  end

  describe "revoke_token/1" do
    test "nulls both current and previous hashes; subsequent lookups fail", %{memory: m} do
      {:ok, old} = Inference.mint_token({:memory, m.id})
      {:ok, new} = Inference.rotate_token({:memory, m.id})

      :ok = Inference.revoke_token({:memory, m.id})

      assert Inference.find_consumer_by_token(old) == nil
      assert Inference.find_consumer_by_token(new) == nil
    end

    test "idempotent — revoking twice is fine", %{memory: m} do
      {:ok, _} = Inference.mint_token({:memory, m.id})
      assert Inference.revoke_token({:memory, m.id}) == :ok
      assert Inference.revoke_token({:memory, m.id}) == :ok
    end
  end

  describe "record_call/2" do
    test "inserts a usage row tagged with the consumer", %{memory: m} do
      {:ok, row} =
        Inference.record_call({:memory, m.id}, %{
          provider: "anthropic",
          model: "claude-haiku-4-5",
          endpoint: "messages",
          duration_ms: 250,
          status: "ok",
          input_tokens: 100,
          output_tokens: 50
        })

      assert row.consumer_type == "memory"
      assert row.consumer_id == m.id
      assert row.provider == "anthropic"
      assert row.input_tokens == 100
      assert row.output_tokens == 50
    end

    test "Idempotency-Key collapses duplicates for the same consumer", %{memory: m} do
      attrs = %{
        provider: "anthropic",
        model: "claude-haiku-4-5",
        endpoint: "messages",
        duration_ms: 250,
        status: "ok",
        input_tokens: 100,
        output_tokens: 50,
        idempotency_key: "abc-123"
      }

      {:ok, row1} = Inference.record_call({:memory, m.id}, attrs)
      {:ok, row2} = Inference.record_call({:memory, m.id}, attrs)

      assert row1.id == row2.id
      assert Repo.aggregate(Usage, :count) == 1
    end

    test "Idempotency-Key does NOT collapse across consumers", %{memory: m, harness: h} do
      attrs = %{
        provider: "anthropic",
        model: "claude-haiku-4-5",
        endpoint: "messages",
        duration_ms: 250,
        status: "ok",
        idempotency_key: "shared-key"
      }

      {:ok, m_row} = Inference.record_call({:memory, m.id}, attrs)
      {:ok, h_row} = Inference.record_call({:harness, h.id}, attrs)

      refute m_row.id == h_row.id
      assert Repo.aggregate(Usage, :count) == 2
    end
  end

  describe "spend_cents/2 + over_cap?/1" do
    setup do
      # Seed pricing: $1 input / $5 output per million tokens (in cents).
      {:ok, _} =
        %Pricing{}
        |> Pricing.changeset(%{
          provider: "anthropic",
          model: "claude-haiku-4-5",
          valid_from: ~D[2026-01-01],
          input_cents_per_million: 100,
          output_cents_per_million: 500
        })
        |> Repo.insert()

      :ok
    end

    test "sums cost across calls; ignores non-ok rows", %{memory: m} do
      base = %{
        provider: "anthropic",
        model: "claude-haiku-4-5",
        endpoint: "messages",
        duration_ms: 250,
        status: "ok",
        input_tokens: 1_000_000,
        output_tokens: 500_000
      }

      {:ok, _} = Inference.record_call({:memory, m.id}, base)
      {:ok, _} = Inference.record_call({:memory, m.id}, Map.put(base, :status, "capped"))

      # One ok call: 1M × 100c/M (input) + 500K × 500c/M (output) = 100 + 250 = 350 cents
      assert Inference.spend_cents({:memory, m.id}, ~U[2026-01-01 00:00:00Z]) == 350
    end

    test "over_cap? false when no cap set", %{memory: m} do
      refute Inference.over_cap?({:memory, m.id})
    end

    test "over_cap? false when under the cap", %{memory: m} do
      :ok = Inference.set_monthly_cap({:memory, m.id}, 1_000)

      {:ok, _} =
        Inference.record_call({:memory, m.id}, %{
          provider: "anthropic",
          model: "claude-haiku-4-5",
          endpoint: "messages",
          duration_ms: 250,
          status: "ok",
          input_tokens: 1_000_000,
          output_tokens: 0
        })

      refute Inference.over_cap?({:memory, m.id})
    end

    test "over_cap? true when at or above the cap", %{memory: m} do
      :ok = Inference.set_monthly_cap({:memory, m.id}, 100)

      {:ok, _} =
        Inference.record_call({:memory, m.id}, %{
          provider: "anthropic",
          model: "claude-haiku-4-5",
          endpoint: "messages",
          duration_ms: 250,
          status: "ok",
          input_tokens: 1_000_000,
          output_tokens: 0
        })

      assert Inference.over_cap?({:memory, m.id})
    end

    test "over_cap? true when shutoff is set, regardless of spend", %{memory: m} do
      :ok = Inference.shutoff({:memory, m.id}, "smoke test")
      assert Inference.over_cap?({:memory, m.id})

      :ok = Inference.clear_shutoff({:memory, m.id})
      refute Inference.over_cap?({:memory, m.id})
    end
  end

  describe "entitlement-mutating operations on a consumer with no entitlement" do
    # Consumer that has a memory row but no MemoryEntitlement row —
    # mimics a half-provisioned brain. The operator surface must NOT
    # silently no-op on shutoff: that would give a false sense of
    # containment when the cap protection isn't actually wired up.
    setup do
      org = org_fixture()
      orphan = memory_fixture(org)
      %{orphan: orphan}
    end

    test "shutoff returns {:error, :no_entitlement} instead of silently succeeding",
         %{orphan: orphan} do
      assert {:error, :no_entitlement} = Inference.shutoff({:memory, orphan.id}, "test")
    end

    test "clear_shutoff returns {:error, :no_entitlement}", %{orphan: orphan} do
      assert {:error, :no_entitlement} = Inference.clear_shutoff({:memory, orphan.id})
    end

    test "set_monthly_cap returns {:error, :no_entitlement}", %{orphan: orphan} do
      assert {:error, :no_entitlement} = Inference.set_monthly_cap({:memory, orphan.id}, 5000)
    end

    test "over_cap? still returns false (mid-provision should not be over its non-existent cap)",
         %{orphan: orphan} do
      refute Inference.over_cap?({:memory, orphan.id})
    end
  end
end
