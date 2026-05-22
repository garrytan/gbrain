defmodule GBrain.HarnessesExtraTest do
  @moduledoc """
  Coverage for the small public functions in `GBrain.Harnesses` that
  don't fit the lifecycle / status / messaging tests but ship a real
  contract:

    - get/1
    - most_recent_for_org/1
    - list_all_with_runtime/0
    - needs_inference_key_setup?/1 (BYOK vs platform plan)
    - get_brain_by_subscription/1 (missing + present)
    - current_machine/1 reload path (in-memory struct stale,
      `harnesses.machine_id` updated in DB after struct was loaded)
    - last_provision_job/1 (none + present)
    - update/2 (rename + validation error)
    - log_persistent/2 (broadcast + transition row written)
  """

  use GBrain.DataCase, async: false

  alias GBrain.Harnesses
  alias GBrain.Harnesses.Harness
  alias GBrain.Machines.Machine
  alias GBrain.Machines.Transition
  alias GBrain.Repo

  import GBrain.TestHelpers

  describe "get/1" do
    test "returns the harness when present" do
      h = harness_fixture(org_fixture())
      assert %Harness{id: id} = Harnesses.get(h.id)
      assert id == h.id
    end

    test "returns nil for an unknown id" do
      assert Harnesses.get(-1) == nil
    end
  end

  describe "most_recent_for_org/1" do
    test "returns nil when the org has no harnesses" do
      org = org_fixture()
      assert Harnesses.most_recent_for_org(org) == nil
    end

    test "picks the harness with the newest inserted_at, not the alphabetic first" do
      org = org_fixture()
      # Insert in alphabetic order — the newest one should still win.
      older = harness_fixture(org, name: "Alpha")
      newer = harness_fixture(org, name: "Bravo")

      # Backdate the older row so ordering is unambiguous without sleeping.
      one_minute_ago =
        DateTime.utc_now() |> DateTime.add(-60, :second) |> DateTime.truncate(:second)

      Repo.update_all(from(h in Harness, where: h.id == ^older.id),
        set: [inserted_at: one_minute_ago]
      )

      assert %Harness{id: id} = Harnesses.most_recent_for_org(org)
      assert id == newer.id
    end
  end

  describe "list_all_with_runtime/0" do
    test "returns every harness across orgs, preloads :entitlement + machine" do
      h1 = harness_fixture(org_fixture(), name: "One")
      h2 = harness_fixture(org_fixture(), name: "Two")

      # Attach a machine + entitlement to h1 to exercise the preload.
      {_, _} = with_machine(h1, %{status: :running, external_id: "mach_x"})
      {:ok, _} = Harnesses.record_entitlement(h1, "sub_h1", "explorer")

      list = Harnesses.list_all_with_runtime()
      ids = Enum.map(list, & &1.id)

      assert h1.id in ids
      assert h2.id in ids

      loaded_h1 = Enum.find(list, &(&1.id == h1.id))

      assert %Harness{entitlement: %{stripe_subscription_id: "sub_h1"}, machine: %Machine{}} =
               loaded_h1
    end
  end

  describe "needs_inference_key_setup?/1" do
    test "false on a platform-key plan (no wizard ever)" do
      h = harness_fixture(org_fixture())
      {:ok, _} = Harnesses.record_entitlement(h, "sub_plat", "explorer")
      h = Repo.get!(Harness, h.id)

      refute Harnesses.needs_inference_key_setup?(h)
    end

    test "true on BYOK when no provider key is attached" do
      h = harness_fixture(org_fixture())
      {:ok, _} = Harnesses.record_entitlement(h, "sub_byok", "bring-your-own-key")
      h = Repo.get!(Harness, h.id)
      # auto_attach in the fixture has nothing to attach (no user keys),
      # so the harness starts BYOK with zero providers wired up.
      assert Harnesses.needs_inference_key_setup?(h)
    end

    test "false on BYOK once a provider key is attached (DB-level)" do
      h = harness_fixture(org_fixture())
      {:ok, _} = Harnesses.record_entitlement(h, "sub_byok_attached", "bring-your-own-key")
      h = Repo.get!(Harness, h.id)

      # Insert the key + attachment rows directly. We don't go through
      # `set_customer_key` because that validates the raw key against
      # the live Anthropic API. The contract under test is "the
      # predicate returns false once `Keys.attached?` returns true,"
      # not the validation flow.
      {:ok, anth} =
        %{
          encrypted_key: "ciphertext-bytes",
          custodian_org_id: h.org_id,
          key_hint: "sk-ant-…test",
          key_hash: :crypto.strong_rand_bytes(32)
        }
        |> then(&GBrain.Inference.Anthropic.Key.changeset(%GBrain.Inference.Anthropic.Key{}, &1))
        |> Repo.insert()

      # Raw SQL so we don't have to construct a schema changeset that
      # may grow new required fields (e.g., the `kind` discriminator
      # on a parallel feature branch). The contract under test is
      # whether the predicate flips once an attachment row exists.
      Repo.query!(
        """
        INSERT INTO harness_anthropic_keys
          (harness_id, anthropic_key_id, attached_at)
        VALUES ($1, $2, $3)
        """,
        [h.id, anth.id, DateTime.utc_now() |> DateTime.to_naive()]
      )

      assert GBrain.Inference.Keys.attached?(h.id, :anthropic)
      refute Harnesses.needs_inference_key_setup?(h)
    end
  end

  describe "get_brain_by_subscription/1" do
    test "returns nil for an unknown subscription id" do
      assert Harnesses.get_brain_by_subscription("sub_does_not_exist") == nil
    end

    test "returns the harness when an entitlement points at the subscription" do
      h = harness_fixture(org_fixture())
      {:ok, _} = Harnesses.record_entitlement(h, "sub_lookup", "explorer")

      assert %Harness{id: id} = Harnesses.get_brain_by_subscription("sub_lookup")
      assert id == h.id
    end
  end

  describe "current_machine/1 reload path" do
    test "stale in-memory struct (machine_id: nil) re-reads the DB" do
      h = harness_fixture(org_fixture())
      # Attach a machine and update the DB row, but keep `h` (which
      # holds machine_id: nil) so the reload branch fires.
      {_, machine} = with_machine(h, %{status: :running, external_id: "mach_reload"})

      stale = %{h | machine_id: nil}
      assert %Machine{id: id} = Harnesses.current_machine(stale)
      assert id == machine.id
    end

    test "stale in-memory struct: row was deleted under us" do
      h = harness_fixture(org_fixture())
      Repo.delete!(h)
      stale = %{h | machine_id: nil}
      assert Harnesses.current_machine(stale) == nil
    end
  end

  describe "last_provision_job/1" do
    test "returns nil when no provision job exists for the harness" do
      h = harness_fixture(org_fixture())
      assert Harnesses.last_provision_job(h) == nil
    end

    test "returns the most recent provision job, with state + attempt fields" do
      h = harness_fixture(org_fixture())

      {:ok, _older} =
        %{harness_id: h.id}
        |> GBrain.Workers.ProvisionHarness.new(scheduled_at: ~U[2026-01-01 00:00:00Z])
        |> Oban.insert()

      {:ok, newer} =
        %{harness_id: h.id}
        |> GBrain.Workers.ProvisionHarness.new(scheduled_at: ~U[2026-01-02 00:00:00Z])
        |> Oban.insert()

      assert job = Harnesses.last_provision_job(h)
      assert job.id == newer.id
      assert is_binary(job.state)
      assert job.attempt == 0
      assert is_integer(job.max_attempts)
    end

    test "ignores jobs for other harnesses (filter by args harness_id)" do
      a = harness_fixture(org_fixture())
      b = harness_fixture(org_fixture())

      {:ok, _b_job} =
        %{harness_id: b.id}
        |> GBrain.Workers.ProvisionHarness.new()
        |> Oban.insert()

      assert Harnesses.last_provision_job(a) == nil
    end
  end

  describe "update/2" do
    test "renames a harness" do
      h = harness_fixture(org_fixture(), name: "Old")
      assert {:ok, %Harness{name: "New"}} = Harnesses.update(h, %{name: "New"})
    end

    test "rejects a blank name (validation error surfaces a changeset)" do
      h = harness_fixture(org_fixture())
      assert {:error, %Ecto.Changeset{} = cs} = Harnesses.update(h, %{name: ""})
      refute cs.valid?
    end
  end

  describe "relink/1" do
    test "{:error, :no_machine} when the harness has no machine attached" do
      h = harness_fixture(org_fixture())
      assert {:error, :no_machine} = Harnesses.relink(h)
    end

    test "{:error, :not_supported_in_dev} for a docker-adapter machine" do
      h = harness_fixture(org_fixture())
      {h, _m} = with_machine(h, %{adapter: :docker, status: :running, external_id: "mach-x"})

      assert {:error, :not_supported_in_dev} = Harnesses.relink(h)
    end
  end

  describe "recover_runtime/1" do
    test "{:error, :no_machine} when the harness has no machine" do
      h = harness_fixture(org_fixture())
      assert {:error, :no_machine} = Harnesses.recover_runtime(h)
    end
  end

  describe "get_backlinks/2" do
    test "always returns {:ok, []} (gbrain MCP has no backlinks tool yet)" do
      h = harness_fixture(org_fixture())
      assert {:ok, []} = Harnesses.get_backlinks(h, "any-slug")
      assert {:ok, []} = Harnesses.get_backlinks(h, "another")
    end
  end

  describe "attach_mcp_server/4" do
    test "{:error, :no_machine} when the harness has no machine" do
      h = harness_fixture(org_fixture())
      # exec/2 returns :no_machine on a harness without a runtime; the
      # attach_mcp_server wrapper just builds the JSON + delegates.
      assert {:error, :no_machine} =
               Harnesses.attach_mcp_server(h, "memex", "https://example.com/sse", "tok-abc")
    end
  end

  describe "exec/2" do
    test "{:error, :no_machine} when the harness has no machine" do
      h = harness_fixture(org_fixture())
      assert {:error, :no_machine} = Harnesses.exec(h, ["echo", "hi"])
    end
  end

  describe "log_persistent/2" do
    test "no-op-but-broadcast when the harness has no machine yet" do
      h = harness_fixture(org_fixture())
      assert :ok = Harnesses.log_persistent(h, "first log line before provisioning")
      # No transition row exists because there's no machine.
      assert Repo.aggregate(Transition, :count) == 0
    end

    test "writes a transition row when a machine is attached" do
      h = harness_fixture(org_fixture())
      {h, machine} = with_machine(h, %{status: :pending})

      assert :ok = Harnesses.log_persistent(h, "Setting up your brain…")

      [t] = Repo.all(Transition)
      assert t.machine_id == machine.id
      # log_event uses current → current so the from/to columns are
      # the same status. The reason carries the message.
      assert t.from_status == t.to_status
      assert t.reason == "Setting up your brain…"
      assert to_string(t.source) == "provision_worker"
    end
  end

  describe "current_mrr_cents/0 — comp entitlements never appear in MRR" do
    test "counts only entitlements with a Stripe subscription id" do
      # The structural definition of MRR: stripe_subscription_id IS NOT
      # NULL. Comp brains have plan_id set so the proxy / backfill
      # work, but no money flows. The MRR query must not count them.
      org = org_fixture()
      paid = harness_fixture(org)
      comp = harness_fixture(org)

      {:ok, _} = Harnesses.record_entitlement(paid, "sub_real_paying_customer", "explorer")
      {:ok, _} = Harnesses.record_entitlement(comp, nil, "explorer")

      assert Harnesses.current_mrr_cents() == 20_000

      # Clearing the Stripe sub on a previously paid entitlement (the
      # subscription.deleted webhook does this) drops it from MRR
      # immediately.
      {:ok, ent} = Harnesses.record_entitlement(paid, nil, "explorer")
      assert is_nil(ent.stripe_subscription_id)

      assert Harnesses.current_mrr_cents() == 0
    end

    test "new_mrr_per_week excludes comp entitlements from its buckets" do
      org = org_fixture()

      h_real = harness_fixture(org)
      h_comp = harness_fixture(org)

      {:ok, _} = Harnesses.record_entitlement(h_real, "sub_real_for_week", "explorer")
      {:ok, _} = Harnesses.record_entitlement(h_comp, nil, "explorer")

      weeks = Harnesses.new_mrr_per_week(2)
      total = Enum.reduce(weeks, 0, fn %{cents: c}, acc -> acc + c end)

      # Only the paid brain contributes.
      assert total == 20_000
    end
  end
end
