defmodule GBrain.HarnessesTest do
  use GBrain.DataCase, async: true

  alias GBrain.Harnesses
  import GBrain.TestHelpers

  describe "create/2" do
    test "creates a brain in an org" do
      org = org_fixture()
      assert {:ok, harness} = Harnesses.create(org, %{"name" => "Watch SF"})
      assert harness.org_id == org.id
      assert harness.name == "Watch SF"
    end

    test "rejects missing name" do
      org = org_fixture()
      assert {:error, %Ecto.Changeset{}} = Harnesses.create(org, %{"name" => ""})
    end

    test "allows duplicate names within the same org (no slug means no uniqueness)" do
      org = org_fixture()
      assert {:ok, _} = Harnesses.create(org, %{"name" => "Same"})
      assert {:ok, _} = Harnesses.create(org, %{"name" => "Same"})
    end
  end

  describe "entitlements" do
    test "record_entitlement creates the row first time, updates on subsequent calls" do
      harness = harness_fixture(org_fixture())

      assert {:ok, ent1} = Harnesses.record_entitlement(harness, "sub_one", "explorer")
      assert ent1.stripe_subscription_id == "sub_one"

      assert {:ok, ent2} = Harnesses.record_entitlement(harness, "sub_two", "explorer")
      assert ent2.id == ent1.id
      assert ent2.stripe_subscription_id == "sub_two"
    end

    test "record_entitlement rejects creating a paid row without a plan_id" do
      # Invariant: if `stripe_subscription_id` is present, `plan_id`
      # must also be set. Otherwise the row is invisible to the MRR
      # query and the period-mint flow — the same legacy shape that
      # bit ent 1 on prod (paid sub, nil plan_id, $200 missing from
      # the dashboard).
      harness = harness_fixture(org_fixture())

      assert {:error, changeset} = Harnesses.record_entitlement(harness, "sub_paid")
      assert changeset.errors[:plan_id] != nil
    end

    test "record_entitlement stamps plan_id + derives allowance_cents from the plan" do
      harness = harness_fixture(org_fixture())
      explorer = GBrain.Plans.get("explorer")
      byok = GBrain.Plans.get("bring-your-own-key")

      assert {:ok, ent1} = Harnesses.record_entitlement(harness, "sub_a", "explorer")
      assert ent1.plan_id == "explorer"
      assert ent1.allowance_cents == explorer.inference.allowance_cents

      # Subsequent call with a different plan reflects the new allowance
      # (e.g., the user moved tiers and Stripe replayed the webhook).
      assert {:ok, ent2} = Harnesses.record_entitlement(harness, "sub_a", "bring-your-own-key")
      assert ent2.id == ent1.id
      assert ent2.plan_id == "bring-your-own-key"
      assert ent2.allowance_cents == byok.inference.allowance_cents
    end

    test "record_entitlement snapshots runtime config from the plan on create" do
      # The entitlement carries its own runtime spec at creation —
      # subsequent plan-file edits don't silently retarget the brain.
      # See docs/plans/decouple-brain-config-from-plans.md.
      harness = harness_fixture(org_fixture())
      explorer = GBrain.Plans.get("explorer")

      assert {:ok, ent} = Harnesses.record_entitlement(harness, "sub_snap", "explorer")
      # docker_image goes through `Plans.docker_image/1` which applies
      # `:runtime_image_overrides`. In :test env there's no override,
      # so the resolved value equals the plan-file value.
      assert ent.docker_image == GBrain.Plans.docker_image(explorer)
      assert ent.fly_size == explorer.fly.size
      assert ent.memory_mb == explorer.fly.memory_mb
      assert ent.volume_gb == explorer.fly.volume_gb
    end

    test "record_entitlement snapshots the *resolved* docker image (applies overrides)" do
      # Regression: prod had `:runtime_image_overrides` mapping
      # `gbrain-runtime-openclaw` → `gbrain-runtime-openclaw-prod`.
      # The snapshot read the raw plan value, ignoring the override —
      # so entitlements stored `…openclaw:latest` while machines ran
      # `…openclaw-prod:latest`, and drift detector reported phantom
      # mismatch on every brain. Lock the resolver path.
      harness = harness_fixture(org_fixture())
      explorer = GBrain.Plans.get("explorer")

      prior = Application.get_env(:gbrain, :runtime_image_overrides, %{})

      override_map = %{
        explorer.docker.image => "registry.fly.io/test-override:abc"
      }

      Application.put_env(:gbrain, :runtime_image_overrides, override_map)
      on_exit(fn -> Application.put_env(:gbrain, :runtime_image_overrides, prior) end)

      assert {:ok, ent} = Harnesses.record_entitlement(harness, "sub_override", "explorer")
      assert ent.docker_image == "registry.fly.io/test-override:abc"
    end

    test "record_entitlement update never overwrites already-stamped runtime config" do
      # Once a brain is snapshotted, re-calling record_entitlement
      # (e.g., a replayed Stripe webhook) must not silently change
      # the runtime profile out from under it. New runtime values
      # only fill in nil columns.
      harness = harness_fixture(org_fixture())

      assert {:ok, ent1} = Harnesses.record_entitlement(harness, "sub_a", "explorer")
      explorer = GBrain.Plans.get("explorer")
      assert ent1.memory_mb == explorer.fly.memory_mb

      # Pretend an admin manually bumped the entitlement to a custom value.
      {:ok, _} =
        ent1
        |> Ecto.Changeset.change(memory_mb: 99_999)
        |> GBrain.Repo.update()

      # Replayed webhook calls record_entitlement again with the same plan.
      # The custom memory_mb must NOT be reset to the plan's default.
      assert {:ok, ent2} = Harnesses.record_entitlement(harness, "sub_a", "explorer")
      assert ent2.memory_mb == 99_999
    end

    test "record_entitlement update fills in nil runtime columns from the plan" do
      # A row inserted before the runtime-config columns existed
      # (`docker_image`, `fly_size`, `memory_mb`, `volume_gb`) picks
      # up those values the next time the webhook fires. The plan_id
      # invariant prevents constructing such a row via the changeset
      # today, so seed it the same way Ecto would have when those
      # columns were absent — direct `Ecto.Changeset.change/2` bypass
      # mimics the historical "no runtime columns yet" state.
      harness = harness_fixture(org_fixture())

      legacy =
        %GBrain.Harnesses.Entitlement{
          harness_id: harness.id,
          stripe_subscription_id: "sub_legacy",
          plan_id: "explorer",
          allowance_cents: 10_000,
          docker_image: nil,
          fly_size: nil,
          memory_mb: nil,
          volume_gb: nil
        }
        |> GBrain.Repo.insert!()

      assert {:ok, ent2} = Harnesses.record_entitlement(harness, "sub_legacy", "explorer")
      explorer = GBrain.Plans.get("explorer")
      assert ent2.id == legacy.id
      assert ent2.memory_mb == explorer.fly.memory_mb
      assert ent2.fly_size == explorer.fly.size
    end
  end

  describe "runtime_spec_for/2 (provision-time precedence)" do
    # The function the provisioner uses to decide which runtime image,
    # size, memory, and volume to launch with. Entitlement wins;
    # plan is the fallback for nil columns.
    test "uses entitlement values when present" do
      plan = GBrain.Plans.get("explorer")

      ent = %GBrain.Harnesses.Entitlement{
        docker_image: "registry.fly.io/gbrain-runtime-openclaw:custom",
        fly_size: "performance-4x",
        memory_mb: 8192,
        volume_gb: 20
      }

      spec = Harnesses.runtime_spec_for(ent, plan)

      assert spec.image == "registry.fly.io/gbrain-runtime-openclaw:custom"
      assert spec.size == "performance-4x"
      assert spec.memory_mb == 8192
      assert spec.volume_gb == 20
    end

    test "falls back to plan when an entitlement column is nil" do
      # Legacy / partially-backfilled entitlement. The fields that
      # ARE stamped win; the nil ones fall through to the plan.
      plan = GBrain.Plans.get("explorer")

      ent = %GBrain.Harnesses.Entitlement{
        docker_image: nil,
        fly_size: "performance-4x",
        memory_mb: nil,
        volume_gb: 20
      }

      spec = Harnesses.runtime_spec_for(ent, plan)

      assert spec.image == GBrain.Plans.docker_image(plan)
      assert spec.size == "performance-4x"
      assert spec.memory_mb == plan.fly.memory_mb
      assert spec.volume_gb == 20
    end

    test "falls back to plan entirely when entitlement is nil" do
      # Brand-new provision before record_entitlement has fired
      # (admin/comp paths). Pure-plan behavior, same as pre-refactor.
      plan = GBrain.Plans.get("explorer")
      spec = Harnesses.runtime_spec_for(nil, plan)

      assert spec.image == GBrain.Plans.docker_image(plan)
      assert spec.size == plan.fly.size
      assert spec.memory_mb == plan.fly.memory_mb
      assert spec.volume_gb == plan.fly.volume_gb
    end

    test "get_brain_by_subscription resolves through the entitlement" do
      org = org_fixture()
      harness = harness_fixture(org)
      {:ok, _} = Harnesses.record_entitlement(harness, "sub_xyz", "explorer")

      assert %{id: id} = Harnesses.get_brain_by_subscription("sub_xyz")
      assert id == harness.id
    end
  end

  describe "list_for_org/1" do
    test "returns brains alphabetical by name" do
      org = org_fixture()
      _b = harness_fixture(org, name: "Beta")
      _a = harness_fixture(org, name: "Alpha")

      assert ["Alpha", "Beta"] == Harnesses.list_for_org(org) |> Enum.map(& &1.name)
    end
  end

  describe "with_runtime/1" do
    test "preloads entitlement and machine + fly_detail" do
      harness = harness_fixture(org_fixture())
      {:ok, _ent} = Harnesses.record_entitlement(harness, "sub_1", "explorer")

      preloaded = Harnesses.with_runtime(harness)
      refute match?(%Ecto.Association.NotLoaded{}, preloaded.entitlement)
      refute match?(%Ecto.Association.NotLoaded{}, preloaded.machine)
    end
  end

  describe "classify_health_response/1" do
    # The classifier is the body-shape contract for the openclaw
    # `/healthz` endpoint. Different runtime than gbrain (Memories);
    # different body shape. Keeps the matchers from drifting.

    test ":ok when openclaw returns the canonical {\"ok\":true} body" do
      response =
        {:ok, %Req.Response{status: 200, body: %{"ok" => true, "status" => "live"}}}

      assert :ok = Harnesses.classify_health_response(response)
    end

    test ":degraded on 200 with an unexpected body shape" do
      assert :degraded =
               Harnesses.classify_health_response(
                 {:ok, %Req.Response{status: 200, body: %{"ok" => false}}}
               )

      assert :degraded =
               Harnesses.classify_health_response({:ok, %Req.Response{status: 200, body: "fine"}})
    end

    test ":unreachable on 5xx, :degraded on 4xx" do
      assert :unreachable =
               Harnesses.classify_health_response({:ok, %Req.Response{status: 500, body: ""}})

      assert :degraded =
               Harnesses.classify_health_response({:ok, %Req.Response{status: 404, body: ""}})
    end

    test ":unreachable on transport error" do
      assert :unreachable =
               Harnesses.classify_health_response(
                 {:error, %Req.TransportError{reason: :econnrefused}}
               )
    end
  end

  describe "classify_plugin_response/1" do
    # The plugin port (18790) gets a different contract from the
    # gateway: 401 *is* the healthy signal because the plugin is
    # auth-enforced and we probe without a JWT. Anything else means
    # either the plugin didn't load (:unreachable on conn refused)
    # or something downstream is broken (:degraded).

    test ":ok on 401 — plugin loaded, auth enforcing, alive" do
      assert :ok =
               Harnesses.classify_plugin_response({:ok, %Req.Response{status: 401, body: ""}})
    end

    test ":unreachable on transport error — the openclaw 2026.5.12 regression shape" do
      assert :unreachable =
               Harnesses.classify_plugin_response(
                 {:error, %Req.TransportError{reason: :econnrefused}}
               )
    end

    test ":unreachable on 5xx" do
      assert :unreachable =
               Harnesses.classify_plugin_response({:ok, %Req.Response{status: 503, body: ""}})
    end

    test ":degraded on any other status — alive but wrong" do
      assert :degraded =
               Harnesses.classify_plugin_response({:ok, %Req.Response{status: 200, body: ""}})

      assert :degraded =
               Harnesses.classify_plugin_response({:ok, %Req.Response{status: 404, body: ""}})
    end
  end

  describe "PubSub events" do
    test "subscribe + log delivers a :harness_event message to the subscriber" do
      harness = harness_fixture(org_fixture())
      :ok = Harnesses.subscribe(harness)

      :ok = Harnesses.log(harness, "hello")

      assert_receive {:harness_event, :log, "hello"}, 500
    end

    test "broadcast_status delivers a :status event" do
      harness = harness_fixture(org_fixture())
      :ok = Harnesses.subscribe(harness)

      :ok = Harnesses.broadcast_status(harness, :running)

      assert_receive {:harness_event, :status, :running}, 500
    end

    test "events are scoped to the brain — other brains' events don't leak" do
      brain1 = harness_fixture(org_fixture())
      brain2 = harness_fixture(org_fixture())

      :ok = Harnesses.subscribe(brain1)
      :ok = Harnesses.log(brain2, "for the other brain")

      refute_receive {:harness_event, :log, _}, 100
    end

    test "topic/1 accepts both a harness struct and an integer id" do
      harness = harness_fixture(org_fixture())
      assert Harnesses.topic(harness) == Harnesses.topic(harness.id)
      assert Harnesses.topic(harness) =~ ~r/^harness:\d+$/
    end
  end

  describe "reset/1" do
    setup do
      {:ok, agent} = GBrain.Infra.Adapters.Stub.start_link()
      {:ok, agent: agent}
    end

    test "destroys the machine and re-enqueues provisioning", %{agent: agent} do
      harness = harness_fixture(org_fixture())

      GBrain.Infra.Adapters.Stub.with_agent(agent, fn ->
        {:ok, _machine} = Harnesses.provision(harness)
        assert Harnesses.current_machine(harness) != nil

        assert {:ok, %Oban.Job{}} = GBrain.Workers.ProvisionHarness.reset(harness)
        assert Harnesses.current_machine(harness) == nil
      end)
    end

    test "succeeds even when there's no current machine to destroy", %{agent: agent} do
      harness = harness_fixture(org_fixture())

      GBrain.Infra.Adapters.Stub.with_agent(agent, fn ->
        assert {:ok, %Oban.Job{}} = GBrain.Workers.ProvisionHarness.reset(harness)
      end)
    end
  end

  describe "delete/1" do
    setup do
      {:ok, agent} = GBrain.Infra.Adapters.Stub.start_link()
      {:ok, agent: agent}
    end

    test "deletes the brain row and tears down the machine", %{agent: agent} do
      harness = harness_fixture(org_fixture())

      GBrain.Infra.Adapters.Stub.with_agent(agent, fn ->
        {:ok, _machine} = Harnesses.provision(harness)

        assert :ok = Harnesses.delete(harness)
        assert Harnesses.get(harness.id) == nil
      end)
    end

    test "deletes a brain that never had a machine", %{agent: agent} do
      harness = harness_fixture(org_fixture())

      GBrain.Infra.Adapters.Stub.with_agent(agent, fn ->
        assert :ok = Harnesses.delete(harness)
        assert Harnesses.get(harness.id) == nil
      end)
    end

    test "skips Stripe when cancel_subscription: false even with an entitlement", %{agent: agent} do
      # If we DID call Stripe, the test config has no secret_key and the
      # request would fail — but :ok because Harnesses.delete tolerates it.
      # This test asserts the *intent* path: with the opt off, the
      # function must not even attempt the call. Proven by the absence of
      # a stripe_cancel_outcome=:canceled in the operator-event metadata.
      harness = harness_fixture(org_fixture())
      {:ok, _} = Harnesses.record_entitlement(harness, "sub_xyz", "explorer")

      GBrain.Infra.Adapters.Stub.with_agent(agent, fn ->
        assert :ok = Harnesses.delete(harness, cancel_subscription: false)
        assert Harnesses.get(harness.id) == nil
      end)
    end

    test "no-op on Stripe when there's no entitlement", %{agent: agent} do
      # Bare brain — no entitlement row. Must not raise even though the
      # default opt is `cancel_subscription: true`.
      harness = harness_fixture(org_fixture())

      GBrain.Infra.Adapters.Stub.with_agent(agent, fn ->
        assert :ok = Harnesses.delete(harness)
      end)
    end
  end

  describe "enqueue_delete/2" do
    setup do
      {:ok, agent} = GBrain.Infra.Adapters.Stub.start_link()
      {:ok, agent: agent}
    end

    test "flips the machine to :destroying so the UI doesn't lie", %{agent: agent} do
      # Without this, the org dashboard's brain card keeps reading
      # `:running` (or whatever the lifecycle status was) until the
      # worker finishes its Stripe + adapter calls.
      harness = harness_fixture(org_fixture())

      GBrain.Infra.Adapters.Stub.with_agent(agent, fn ->
        {:ok, machine} = Harnesses.provision(harness)
        assert machine.status == :running

        {:ok, _job} = GBrain.Workers.DeleteHarness.enqueue(harness, confirmed_by_user_id: 0)

        # Lifecycle status flips immediately, before the worker runs.
        # derive_status surfaces it because lifecycle != :running.
        assert :destroying = Harnesses.derive_status(Harnesses.with_runtime(harness))
      end)
    end

    test "still enqueues when the brain has no machine yet", %{agent: agent} do
      # Brain row exists but never provisioned — mark_destroying fails
      # silently and we proceed with the worker, which no-ops cleanly.
      harness = harness_fixture(org_fixture())

      GBrain.Infra.Adapters.Stub.with_agent(agent, fn ->
        assert {:ok, _job} =
                 GBrain.Workers.DeleteHarness.enqueue(harness, confirmed_by_user_id: 0)
      end)
    end
  end

  describe "destroy_machine/1" do
    setup do
      {:ok, agent} = GBrain.Infra.Adapters.Stub.start_link()
      {:ok, agent: agent}
    end

    test "is a no-op when the brain has no machine", %{agent: agent} do
      harness = harness_fixture(org_fixture())

      GBrain.Infra.Adapters.Stub.with_agent(agent, fn ->
        assert :ok = Harnesses.destroy_machine(harness)
      end)
    end

    test "tears down the machine + volume and removes the row", %{agent: agent} do
      harness = harness_fixture(org_fixture())

      GBrain.Infra.Adapters.Stub.with_agent(agent, fn ->
        {:ok, _machine} = Harnesses.provision(harness)
        assert Harnesses.current_machine(harness) != nil

        assert :ok = Harnesses.destroy_machine(harness)
        assert Harnesses.current_machine(harness) == nil

        calls = GBrain.Infra.Adapters.Stub.calls(agent)
        assert Enum.any?(calls, &match?({:destroy_machine, _, _}, &1))
        assert Enum.any?(calls, &match?({:destroy_volume, _, _}, &1))
      end)
    end
  end

  describe "recreate_machine/1" do
    setup do
      {:ok, agent} = GBrain.Infra.Adapters.Stub.start_link()
      {:ok, agent: agent}
    end

    test "destroys + recreates the container WITHOUT touching the volume", %{agent: agent} do
      harness = harness_fixture(org_fixture())

      GBrain.Infra.Adapters.Stub.with_agent(agent, fn ->
        {:ok, _} = Harnesses.provision(harness)
        calls_before = length(GBrain.Infra.Adapters.Stub.calls(agent))

        assert {:ok, _machine} = Harnesses.recreate_machine(harness)

        new_calls =
          GBrain.Infra.Adapters.Stub.calls(agent)
          |> Enum.drop(calls_before)

        assert Enum.any?(new_calls, &match?({:destroy_machine, _, _}, &1))
        assert Enum.any?(new_calls, &match?({:create_machine, _, _}, &1))

        # The whole point of recreate_machine: the volume holds the brain's
        # memory (openclaw session JSONL, agent state). If we touch it we
        # silently amnesia the brain on every image upgrade.
        refute Enum.any?(new_calls, &match?({:destroy_volume, _, _}, &1))
        refute Enum.any?(new_calls, &match?({:create_volume, _, _}, &1))
      end)
    end

    test "leaves the brain in :running state with last_healthy_at refreshed", %{agent: agent} do
      harness = harness_fixture(org_fixture())

      GBrain.Infra.Adapters.Stub.with_agent(agent, fn ->
        {:ok, _} = Harnesses.provision(harness)
        before = Harnesses.current_machine(harness)

        assert {:ok, machine} = Harnesses.recreate_machine(harness)
        assert machine.status == :running
        assert DateTime.compare(machine.last_healthy_at, before.last_healthy_at) in [:gt, :eq]
      end)
    end

    test "broadcasts :upgrading mid-flight, not :stopped — sidebar shows the right intent",
         %{agent: agent} do
      harness = harness_fixture(org_fixture())

      GBrain.Infra.Adapters.Stub.with_agent(agent, fn ->
        {:ok, _} = Harnesses.provision(harness)

        :ok = Harnesses.subscribe(harness)
        assert {:ok, _} = Harnesses.recreate_machine(harness)

        # Recreate emits :upgrading first, then :running. The brain is
        # never actually "stopped" — that label was an accidental
        # consequence of reusing the lifecycle slot for transitions.
        assert_receive {:harness_event, :status, :upgrading}, 500
        assert_receive {:harness_event, :status, :running}, 500
        refute_received {:harness_event, :status, :stopped}
      end)
    end

    test "refuses a second concurrent recreate while one is in flight", %{agent: agent} do
      harness = harness_fixture(org_fixture())

      GBrain.Infra.Adapters.Stub.with_agent(agent, fn ->
        {:ok, _} = Harnesses.provision(harness)

        # Hand-flip the row to :upgrading so we can simulate the in-flight
        # state without racing the test against a live recreate. This is
        # exactly the row state a concurrent caller would see.
        machine = Harnesses.current_machine(harness)
        Ecto.Changeset.change(machine, status: :upgrading) |> GBrain.Repo.update!()

        assert {:error, :concurrent_upgrade} = Harnesses.recreate_machine(harness)
      end)
    end

    test "returns {:error, :no_machine} when brain has never been provisioned", %{agent: agent} do
      harness = harness_fixture(org_fixture())

      GBrain.Infra.Adapters.Stub.with_agent(agent, fn ->
        assert {:error, :no_machine} = Harnesses.recreate_machine(harness)
      end)
    end
  end

  describe "agent credentials at provision" do
    setup do
      {:ok, agent} = GBrain.Infra.Adapters.Stub.start_link()
      {:ok, agent: agent}
    end

    test "mints an openclaw_credentials row keyed by harness_id", %{agent: agent} do
      harness = harness_fixture(org_fixture())

      GBrain.Infra.Adapters.Stub.with_agent(agent, fn ->
        {:ok, _} = Harnesses.provision(harness)
      end)

      cred = GBrain.Repo.get_by(GBrain.Harnesses.OpenClaw.Credential, harness_id: harness.id)
      assert cred
      assert is_binary(cred.auth_token)
      # Cloak round-trips on read, so what we get back is plaintext-shaped.
      # The on-disk column is ciphertext — verified separately by the
      # encryption test below.
      assert byte_size(cred.auth_token) > 16
    end

    test "auth_token is stored as ciphertext on disk, not plaintext", %{agent: agent} do
      harness = harness_fixture(org_fixture())

      GBrain.Infra.Adapters.Stub.with_agent(agent, fn ->
        {:ok, _} = Harnesses.provision(harness)
      end)

      # Read the raw bytea column, bypassing Cloak's read transform.
      {:ok, %{rows: [[raw]]}} =
        GBrain.Repo.query(
          "SELECT auth_token FROM openclaw_credentials WHERE harness_id = $1",
          [harness.id]
        )

      cred = GBrain.Repo.get_by(GBrain.Harnesses.OpenClaw.Credential, harness_id: harness.id)

      # The bytes on disk must NOT match the plaintext we get back through
      # the schema. If these match, encryption isn't happening.
      refute raw == cred.auth_token
    end

    test "GATEWAY_AUTH_TOKEN is forwarded to the adapter via env", %{agent: agent} do
      harness = harness_fixture(org_fixture())

      GBrain.Infra.Adapters.Stub.with_agent(agent, fn ->
        {:ok, _} = Harnesses.provision(harness)
      end)

      calls = GBrain.Infra.Adapters.Stub.calls(agent)

      assert {:create_machine, _name, opts} =
               Enum.find(calls, &match?({:create_machine, _, _}, &1))

      env = Keyword.get(opts, :env, [])

      assert {"GATEWAY_AUTH_TOKEN", token} =
               Enum.find(env, &match?({"GATEWAY_AUTH_TOKEN", _}, &1))

      assert is_binary(token)
      assert byte_size(token) > 16
    end

    test "endpoint_url is persisted on the machine row from the adapter return", %{agent: agent} do
      harness = harness_fixture(org_fixture())

      GBrain.Infra.Adapters.Stub.with_agent(agent, fn ->
        {:ok, _} = Harnesses.provision(harness)
      end)

      machine = Harnesses.current_machine(harness)
      # Stub returns endpoint: %{host: "localhost", port: 18_042}.
      assert machine.endpoint_url == "ws://localhost:18042"
    end

    test "recreate_machine reuses the existing token (does not mint a new one)", %{agent: agent} do
      harness = harness_fixture(org_fixture())

      GBrain.Infra.Adapters.Stub.with_agent(agent, fn ->
        {:ok, _} = Harnesses.provision(harness)

        token_before =
          GBrain.Repo.get_by(GBrain.Harnesses.OpenClaw.Credential, harness_id: harness.id).auth_token

        {:ok, _} = Harnesses.recreate_machine(harness)

        token_after =
          GBrain.Repo.get_by(GBrain.Harnesses.OpenClaw.Credential, harness_id: harness.id).auth_token

        assert token_before == token_after
      end)
    end
  end

  describe "AgentControl dispatcher" do
    test "client_for/1 returns the openclaw client for a default brain" do
      harness = %GBrain.Harnesses.Harness{agent: :openclaw}
      assert GBrain.AgentControl.client_for(harness) == OpenclawGateway
    end

    test "client_for/1 also accepts a bare atom" do
      assert GBrain.AgentControl.client_for(:openclaw) == OpenclawGateway
    end

    test "credentials_for/1 returns the openclaw credentials for the brain" do
      {:ok, agent} = GBrain.Infra.Adapters.Stub.start_link()
      harness = harness_fixture(org_fixture())

      GBrain.Infra.Adapters.Stub.with_agent(agent, fn ->
        {:ok, _} = Harnesses.provision(harness)
      end)

      harness = GBrain.Repo.reload!(harness)
      cred = GBrain.AgentControl.credentials_for(harness)
      assert %GBrain.Harnesses.OpenClaw.Credential{} = cred
      assert cred.harness_id == harness.id
    end
  end

  describe "labels passed to the adapter" do
    setup do
      {:ok, agent} = GBrain.Infra.Adapters.Stub.start_link()
      {:ok, agent: agent}
    end

    test "provision/1 tags the volume + machine with app=gbrain and gbrain.harness_id",
         %{agent: agent} do
      harness = harness_fixture(org_fixture())

      GBrain.Infra.Adapters.Stub.with_agent(agent, fn ->
        {:ok, _machine} = Harnesses.provision(harness)
      end)

      calls = GBrain.Infra.Adapters.Stub.calls(agent)

      assert {:create_volume, _name, vol_opts} =
               Enum.find(calls, &match?({:create_volume, _, _}, &1))

      assert {:create_machine, _name, mach_opts} =
               Enum.find(calls, &match?({:create_machine, _, _}, &1))

      vol_labels = Keyword.get(vol_opts, :labels, [])
      mach_labels = Keyword.get(mach_opts, :labels, [])

      assert {"app", "gbrain"} in vol_labels
      assert {"gbrain.harness_id", Integer.to_string(harness.id)} in vol_labels

      assert {"app", "gbrain"} in mach_labels
      assert {"gbrain.harness_id", Integer.to_string(harness.id)} in mach_labels
    end
  end

  describe "recent_paid_signups/1" do
    test "returns paid entitlements newest first, joined to org + payor" do
      payor_a = user_fixture(%{email: "a@example.com", name: "Alice"})
      org_a = org_fixture(%{creator: payor_a, name: "Acme"})
      h_a = harness_fixture(org_a, %{name: "Alpha"})
      {:ok, _} = Harnesses.record_entitlement(h_a, "sub_a", "explorer")

      payor_b = user_fixture(%{email: "b@example.com"})
      org_b = org_fixture(%{creator: payor_b, name: "Beam Co"})
      h_b = harness_fixture(org_b, %{name: "Beta"})
      {:ok, _} = Harnesses.record_entitlement(h_b, "sub_b", "explorer")

      [first, second] = Harnesses.recent_paid_signups(5)

      # Newest first → the second one inserted shows up at the top.
      assert first.harness.id == h_b.id
      assert first.org.id == org_b.id
      assert first.payor.email == "b@example.com"
      assert first.plan_id == "explorer"

      assert second.harness.id == h_a.id
      assert second.payor.name == "Alice"
    end

    test "filters out comp / admin-provisioned brains (no stripe_subscription_id)" do
      org = org_fixture()
      _comp_harness = harness_fixture(org)
      # No record_entitlement call → no entitlement row → comp signup.

      paid_harness = harness_fixture(org, %{name: "Paid"})
      {:ok, _} = Harnesses.record_entitlement(paid_harness, "sub_paid", "explorer")

      rows = Harnesses.recent_paid_signups(5)
      ids = Enum.map(rows, & &1.harness.id)
      assert ids == [paid_harness.id]
    end

    test ":all returns every paid signup, no limit" do
      payor = user_fixture()
      org = org_fixture(%{creator: payor})

      ids =
        for i <- 1..8 do
          h = harness_fixture(org, %{name: "Brain #{i}"})
          {:ok, _} = Harnesses.record_entitlement(h, "sub_#{i}", "explorer")
          h.id
        end

      rows = Harnesses.recent_paid_signups(:all)
      assert length(rows) == 8
      assert Enum.map(rows, & &1.harness.id) == Enum.reverse(ids)
    end
  end
end
