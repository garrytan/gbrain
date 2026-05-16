defmodule GBrain.InferenceTest do
  use GBrain.DataCase, async: true

  alias GBrain.Inference
  alias GBrain.Inference.Usage
  alias GBrain.Repo
  alias GBrain.Harnesses.Harness
  alias GBrain.Harnesses.Entitlement, as: HarnessEntitlement

  import GBrain.TestHelpers

  setup do
    org = org_fixture()
    harness = harness_fixture(org)

    {:ok, ent} =
      HarnessEntitlement.changeset(%{harness_id: harness.id}) |> Repo.insert()

    {:ok, harness: harness, ent: ent}
  end

  describe "mint_token/1" do
    test "issues a unique token, persists only the hash, returns plaintext once", %{
      harness: h
    } do
      {:ok, token} = Inference.mint_token({:harness, h.id})

      assert is_binary(token)
      # Prefix encodes consumer kind so find_consumer_by_token can
      # route to the right table in a single query.
      assert String.starts_with?(token, "gbi_h_")

      reloaded = Repo.get!(Harness, h.id)
      assert reloaded.inference_token_hash == :crypto.hash(:sha256, token)
    end

    test "find_consumer_by_token rejects tokens with unknown prefixes", _ do
      assert Inference.find_consumer_by_token("gbi_doesnotexist") == nil
      assert Inference.find_consumer_by_token("random_garbage") == nil
      assert Inference.find_consumer_by_token("") == nil
    end

    test "re-minting replaces the existing token", %{harness: h} do
      {:ok, t1} = Inference.mint_token({:harness, h.id})
      {:ok, t2} = Inference.mint_token({:harness, h.id})

      assert t1 != t2
      assert Inference.find_consumer_by_token(t1) == nil
      assert Inference.find_consumer_by_token(t2) == {:harness, h.id}
    end
  end

  describe "ensure_token/1 — idempotent variant for provisioning" do
    test "mints on first call, returns the same plaintext on subsequent calls", %{harness: h} do
      {:ok, t1} = Inference.ensure_token({:harness, h.id})
      {:ok, t2} = Inference.ensure_token({:harness, h.id})
      {:ok, t3} = Inference.ensure_token({:harness, h.id})

      assert t1 == t2
      assert t2 == t3
      assert Inference.find_consumer_by_token(t1) == {:harness, h.id}
    end
  end

  describe "find_consumer_by_token/1" do
    test "returns nil for unknown tokens", _ do
      assert Inference.find_consumer_by_token("gbi_does-not-exist") == nil
      assert Inference.find_consumer_by_token("") == nil
    end

    test "returns the consumer for the current token", %{harness: h} do
      {:ok, token} = Inference.mint_token({:harness, h.id})
      assert Inference.find_consumer_by_token(token) == {:harness, h.id}
    end

    test "accepts the previous token within the rotation window", %{harness: h} do
      {:ok, old} = Inference.mint_token({:harness, h.id})
      {:ok, new} = Inference.rotate_token({:harness, h.id})

      assert Inference.find_consumer_by_token(old) == {:harness, h.id}
      assert Inference.find_consumer_by_token(new) == {:harness, h.id}
      assert old != new
    end

    test "rejects the previous token after expiry", %{harness: h} do
      {:ok, old} = Inference.mint_token({:harness, h.id})
      {:ok, _new} = Inference.rotate_token({:harness, h.id})

      # Force the previous-token expiry into the past.
      Repo.get!(Harness, h.id)
      |> Ecto.Changeset.change(%{
        previous_inference_token_expires_at: DateTime.add(DateTime.utc_now(), -60, :second)
      })
      |> Repo.update!()

      assert Inference.find_consumer_by_token(old) == nil
    end
  end

  describe "revoke_token/1" do
    test "nulls both current and previous hashes; subsequent lookups fail", %{harness: h} do
      {:ok, old} = Inference.mint_token({:harness, h.id})
      {:ok, new} = Inference.rotate_token({:harness, h.id})

      :ok = Inference.revoke_token({:harness, h.id})

      assert Inference.find_consumer_by_token(old) == nil
      assert Inference.find_consumer_by_token(new) == nil
    end

    test "idempotent — revoking twice is fine", %{harness: h} do
      {:ok, _} = Inference.mint_token({:harness, h.id})
      assert Inference.revoke_token({:harness, h.id}) == :ok
      assert Inference.revoke_token({:harness, h.id}) == :ok
    end
  end

  describe "record_call/2" do
    test "inserts a usage row tagged with the consumer", %{harness: h} do
      {:ok, row} =
        Inference.record_call({:harness, h.id}, %{
          provider: "anthropic",
          model: "claude-haiku-4-5",
          endpoint: "messages",
          duration_ms: 250,
          status: "ok",
          input_tokens: 100,
          output_tokens: 50
        })

      assert row.consumer_type == "harness"
      assert row.consumer_id == h.id
      assert row.provider == "anthropic"
      assert row.input_tokens == 100
      assert row.output_tokens == 50
    end

    test "Idempotency-Key collapses duplicates for the same consumer", %{harness: h} do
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

      {:ok, row1} = Inference.record_call({:harness, h.id}, attrs)
      {:ok, row2} = Inference.record_call({:harness, h.id}, attrs)

      assert row1.id == row2.id
      assert Repo.aggregate(Usage, :count) == 1
    end

    test "Idempotency-Key does NOT collapse across consumers", %{harness: h} do
      org = org_fixture()
      other = harness_fixture(org)

      attrs = %{
        provider: "anthropic",
        model: "claude-haiku-4-5",
        endpoint: "messages",
        duration_ms: 250,
        status: "ok",
        idempotency_key: "shared-key"
      }

      {:ok, row_a} = Inference.record_call({:harness, h.id}, attrs)
      {:ok, row_b} = Inference.record_call({:harness, other.id}, attrs)

      refute row_a.id == row_b.id
      assert Repo.aggregate(Usage, :count) == 2
    end
  end

  describe "spend_cents/2 + shutoff?/1" do
    test "sums cost across calls; ignores non-ok rows", %{harness: h} do
      base = %{
        provider: "anthropic",
        model: "claude-haiku-4-5-20251001",
        endpoint: "messages",
        duration_ms: 250,
        status: "ok",
        input_tokens: 1_000_000,
        output_tokens: 500_000
      }

      {:ok, _} = Inference.record_call({:harness, h.id}, base)
      {:ok, _} = Inference.record_call({:harness, h.id}, Map.put(base, :status, "upstream_error"))

      # One ok call: 1M × 100c/M (input) + 500K × 500c/M (output) = 100 + 250 = 350 cents
      assert Inference.spend_cents({:harness, h.id}, ~U[2026-01-01 00:00:00Z]) == 350
    end

    test "shutoff? false by default", %{harness: h} do
      refute Inference.shutoff?({:harness, h.id})
    end

    test "shutoff? true after shutoff/2; false after clear_shutoff/1", %{harness: h} do
      :ok = Inference.shutoff({:harness, h.id}, "smoke test")
      assert Inference.shutoff?({:harness, h.id})

      :ok = Inference.clear_shutoff({:harness, h.id})
      refute Inference.shutoff?({:harness, h.id})
    end

    test "shutoff? false when consumer has no entitlement", _ do
      org = org_fixture()
      orphan = harness_fixture(org)
      refute Inference.shutoff?({:harness, orphan.id})
    end
  end

  describe "effective_threshold_cents/1" do
    setup do
      prior = Application.get_env(:gbrain, :inference, [])
      on_exit(fn -> Application.put_env(:gbrain, :inference, prior) end)
      :ok
    end

    test "nil plan value → falls back to system floor" do
      Application.put_env(:gbrain, :inference, max_threshold_cents: 50_000)
      assert Inference.effective_threshold_cents(nil) == 50_000
    end

    test "plan value below floor → plan value wins (no widening)" do
      Application.put_env(:gbrain, :inference, max_threshold_cents: 50_000)
      assert Inference.effective_threshold_cents(10_000) == 10_000
    end

    test "plan value above floor → floor wins (fat-finger guard)" do
      Application.put_env(:gbrain, :inference, max_threshold_cents: 50_000)
      assert Inference.effective_threshold_cents(1_000_000) == 50_000
    end

    test "defaults to 100_000 when no config is set" do
      Application.delete_env(:gbrain, :inference)
      assert Inference.effective_threshold_cents(nil) == 100_000
    end
  end

  describe "maybe_auto_shutoff/1" do
    setup do
      prior = Application.get_env(:gbrain, :inference, [])

      on_exit(fn ->
        Application.put_env(:gbrain, :inference, prior)
      end)

      :ok
    end

    defp record_ok(harness_id, input, output) do
      Inference.record_call({:harness, harness_id}, %{
        provider: "anthropic",
        model: "claude-haiku-4-5-20251001",
        endpoint: "messages",
        duration_ms: 100,
        status: "ok",
        input_tokens: input,
        output_tokens: output
      })
    end

    test "no trip when spend < threshold", %{harness: h, ent: ent} do
      ent |> Ecto.Changeset.change(threshold_cents: 1000) |> Repo.update!()

      # 1M input × 100c/M = 100 cents, well below 1000-cent threshold
      {:ok, _} = record_ok(h.id, 1_000_000, 0)

      assert Inference.maybe_auto_shutoff({:harness, h.id}) == :ok
      refute Inference.shutoff?({:harness, h.id})
    end

    test "trips and returns details when spend ≥ threshold", %{harness: h, ent: ent} do
      ent |> Ecto.Changeset.change(threshold_cents: 100) |> Repo.update!()

      # 1M input × 100c/M = 100 cents, equal to threshold
      {:ok, _} = record_ok(h.id, 1_000_000, 0)

      assert {:tripped, info} = Inference.maybe_auto_shutoff({:harness, h.id})
      assert info.spend_cents == 100
      assert info.threshold_cents == 100
      assert %DateTime{} = info.window_started_at
      assert Inference.shutoff?({:harness, h.id})
    end

    test "second call after a trip is a no-op (idempotent)", %{harness: h, ent: ent} do
      ent |> Ecto.Changeset.change(threshold_cents: 100) |> Repo.update!()
      {:ok, _} = record_ok(h.id, 1_000_000, 0)
      assert {:tripped, _} = Inference.maybe_auto_shutoff({:harness, h.id})

      # Already shut off — next invocation returns :ok without a second
      # trip event (so the caller doesn't fire a second email).
      assert Inference.maybe_auto_shutoff({:harness, h.id}) == :ok
    end

    test "no entitlement → :ok (half-provisioned harness path)", _ do
      org = org_fixture()
      orphan = harness_fixture(org)
      assert Inference.maybe_auto_shutoff({:harness, orphan.id}) == :ok
    end

    test "nil entitlement threshold falls back to config floor", %{harness: h, ent: _ent} do
      # Threshold left nil on the entitlement; config floor at 50 cents.
      Application.put_env(:gbrain, :inference, max_threshold_cents: 50)
      {:ok, _} = record_ok(h.id, 1_000_000, 0)

      assert {:tripped, info} = Inference.maybe_auto_shutoff({:harness, h.id})
      assert info.threshold_cents == 50
    end
  end

  describe "entitlement-mutating operations on a consumer with no entitlement" do
    # Consumer that has a harness row but no HarnessEntitlement row —
    # mimics a half-provisioned harness. The operator surface must NOT
    # silently no-op on shutoff: that would give a false sense of
    # containment when the cap protection isn't actually wired up.
    setup do
      org = org_fixture()
      orphan = harness_fixture(org)
      %{orphan: orphan}
    end

    test "shutoff returns {:error, :no_entitlement} instead of silently succeeding",
         %{orphan: orphan} do
      assert {:error, :no_entitlement} = Inference.shutoff({:harness, orphan.id}, "test")
    end

    test "clear_shutoff returns {:error, :no_entitlement}", %{orphan: orphan} do
      assert {:error, :no_entitlement} = Inference.clear_shutoff({:harness, orphan.id})
    end

    test "shutoff? still returns false (mid-provision is not 'shut off')",
         %{orphan: orphan} do
      refute Inference.shutoff?({:harness, orphan.id})
    end
  end

  describe "byok_key/2 and byok?/1" do
    setup do
      payor = user_fixture()
      org = org_fixture(creator: payor)
      harness = harness_fixture(org)
      consumer = {:harness, harness.id}

      {:ok, customer} = GBrain.Customers.ensure_for_user(payor, "cus_byok_test")
      {:ok, payor: payor, org: org, harness: harness, consumer: consumer, customer: customer}
    end

    test "byok_key returns :none when no key is on file", %{consumer: c} do
      assert Inference.byok_key(c, :anthropic) == :none
      assert Inference.byok_key(c, "openai") == :none
    end

    test "byok_key returns the key when the payor user has one for that provider",
         %{consumer: c, customer: customer} do
      {:ok, _} =
        GBrain.Customers.set_inference_key(customer, "anthropic", "sk-ant-paid-by-customer",
          validator: fn _, _ -> :ok end
        )

      assert {:ok, "sk-ant-paid-by-customer"} = Inference.byok_key(c, :anthropic)
      assert Inference.byok_key(c, :openai) == :none
    end

    test "byok? mirrors byok_key — true once a key is on file, regardless of provider",
         %{consumer: c, customer: customer} do
      refute Inference.byok?(c)

      {:ok, _} =
        GBrain.Customers.set_inference_key(customer, "openai", "sk-proj-customer",
          validator: fn _, _ -> :ok end
        )

      assert Inference.byok?(c)
    end

    test "returns :none for an orphan harness whose payor has no Customer row" do
      org = org_fixture()
      orphan = harness_fixture(org)

      assert Inference.byok_key({:harness, orphan.id}, :anthropic) == :none
      refute Inference.byok?({:harness, orphan.id})
    end
  end
end
