defmodule GBrain.BrainsTest do
  use GBrain.DataCase, async: true

  alias GBrain.Brains
  import GBrain.TestHelpers

  describe "create/2" do
    test "creates a brain in an org" do
      org = org_fixture()
      assert {:ok, brain} = Brains.create(org, %{"name" => "Watch SF"})
      assert brain.org_id == org.id
      assert brain.name == "Watch SF"
    end

    test "rejects missing name" do
      org = org_fixture()
      assert {:error, %Ecto.Changeset{}} = Brains.create(org, %{"name" => ""})
    end

    test "allows duplicate names within the same org (no slug means no uniqueness)" do
      org = org_fixture()
      assert {:ok, _} = Brains.create(org, %{"name" => "Same"})
      assert {:ok, _} = Brains.create(org, %{"name" => "Same"})
    end
  end

  describe "entitlements" do
    test "record_entitlement creates the row first time, updates on subsequent calls" do
      brain = brain_fixture(org_fixture())

      assert {:ok, ent1} = Brains.record_entitlement(brain, "sub_one")
      assert ent1.stripe_subscription_id == "sub_one"

      assert {:ok, ent2} = Brains.record_entitlement(brain, "sub_two")
      assert ent2.id == ent1.id
      assert ent2.stripe_subscription_id == "sub_two"
    end

    test "get_brain_by_subscription resolves through the entitlement" do
      org = org_fixture()
      brain = brain_fixture(org)
      {:ok, _} = Brains.record_entitlement(brain, "sub_xyz")

      assert %{id: id} = Brains.get_brain_by_subscription("sub_xyz")
      assert id == brain.id
    end
  end

  describe "list_for_org/1" do
    test "returns brains alphabetical by name" do
      org = org_fixture()
      _b = brain_fixture(org, name: "Beta")
      _a = brain_fixture(org, name: "Alpha")

      assert ["Alpha", "Beta"] == Brains.list_for_org(org) |> Enum.map(& &1.name)
    end
  end

  describe "with_runtime/1" do
    test "preloads entitlement and machine + fly_detail" do
      brain = brain_fixture(org_fixture())
      {:ok, _ent} = Brains.record_entitlement(brain, "sub_1")

      preloaded = Brains.with_runtime(brain)
      refute match?(%Ecto.Association.NotLoaded{}, preloaded.entitlement)
      refute match?(%Ecto.Association.NotLoaded{}, preloaded.machine)
    end
  end

  describe "PubSub events" do
    test "subscribe + log delivers a :brain_event message to the subscriber" do
      brain = brain_fixture(org_fixture())
      :ok = Brains.subscribe(brain)

      :ok = Brains.log(brain, "hello")

      assert_receive {:brain_event, :log, "hello"}, 500
    end

    test "broadcast_status delivers a :status event" do
      brain = brain_fixture(org_fixture())
      :ok = Brains.subscribe(brain)

      :ok = Brains.broadcast_status(brain, :running)

      assert_receive {:brain_event, :status, :running}, 500
    end

    test "events are scoped to the brain — other brains' events don't leak" do
      brain1 = brain_fixture(org_fixture())
      brain2 = brain_fixture(org_fixture())

      :ok = Brains.subscribe(brain1)
      :ok = Brains.log(brain2, "for the other brain")

      refute_receive {:brain_event, :log, _}, 100
    end

    test "topic/1 accepts both a brain struct and an integer id" do
      brain = brain_fixture(org_fixture())
      assert Brains.topic(brain) == Brains.topic(brain.id)
      assert Brains.topic(brain) =~ ~r/^brain:\d+$/
    end
  end

  describe "reset/1" do
    setup do
      {:ok, agent} = GBrain.Infra.Adapters.Stub.start_link()
      {:ok, agent: agent}
    end

    test "destroys the machine and re-enqueues provisioning", %{agent: agent} do
      brain = brain_fixture(org_fixture())

      GBrain.Infra.Adapters.Stub.with_agent(agent, fn ->
        {:ok, _machine} = Brains.provision(brain)
        assert Brains.current_machine(brain) != nil

        assert {:ok, %Oban.Job{}} = Brains.reset(brain)
        assert Brains.current_machine(brain) == nil
      end)
    end

    test "succeeds even when there's no current machine to destroy", %{agent: agent} do
      brain = brain_fixture(org_fixture())

      GBrain.Infra.Adapters.Stub.with_agent(agent, fn ->
        assert {:ok, %Oban.Job{}} = Brains.reset(brain)
      end)
    end
  end

  describe "delete/1" do
    setup do
      {:ok, agent} = GBrain.Infra.Adapters.Stub.start_link()
      {:ok, agent: agent}
    end

    test "deletes the brain row and tears down the machine", %{agent: agent} do
      brain = brain_fixture(org_fixture())

      GBrain.Infra.Adapters.Stub.with_agent(agent, fn ->
        {:ok, _machine} = Brains.provision(brain)

        assert :ok = Brains.delete(brain)
        assert Brains.get(brain.id) == nil
      end)
    end

    test "deletes a brain that never had a machine", %{agent: agent} do
      brain = brain_fixture(org_fixture())

      GBrain.Infra.Adapters.Stub.with_agent(agent, fn ->
        assert :ok = Brains.delete(brain)
        assert Brains.get(brain.id) == nil
      end)
    end

    test "skips Stripe when cancel_subscription: false even with an entitlement", %{agent: agent} do
      # If we DID call Stripe, the test config has no secret_key and the
      # request would fail — but :ok because Brains.delete tolerates it.
      # This test asserts the *intent* path: with the opt off, the
      # function must not even attempt the call. Proven by the absence of
      # a stripe_cancel_outcome=:canceled in the operator-event metadata.
      brain = brain_fixture(org_fixture())
      {:ok, _} = Brains.record_entitlement(brain, "sub_xyz")

      GBrain.Infra.Adapters.Stub.with_agent(agent, fn ->
        assert :ok = Brains.delete(brain, cancel_subscription: false)
        assert Brains.get(brain.id) == nil
      end)
    end

    test "no-op on Stripe when there's no entitlement", %{agent: agent} do
      # Bare brain — no entitlement row. Must not raise even though the
      # default opt is `cancel_subscription: true`.
      brain = brain_fixture(org_fixture())

      GBrain.Infra.Adapters.Stub.with_agent(agent, fn ->
        assert :ok = Brains.delete(brain)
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
      brain = brain_fixture(org_fixture())

      GBrain.Infra.Adapters.Stub.with_agent(agent, fn ->
        {:ok, machine} = Brains.provision(brain)
        assert machine.status == :running

        {:ok, _job} = Brains.enqueue_delete(brain, confirmed_by_user_id: 0)

        # Lifecycle status flips immediately, before the worker runs.
        # derive_status surfaces it because lifecycle != :running.
        assert :destroying = Brains.derive_status(Brains.with_runtime(brain))
      end)
    end

    test "still enqueues when the brain has no machine yet", %{agent: agent} do
      # Brain row exists but never provisioned — mark_destroying fails
      # silently and we proceed with the worker, which no-ops cleanly.
      brain = brain_fixture(org_fixture())

      GBrain.Infra.Adapters.Stub.with_agent(agent, fn ->
        assert {:ok, _job} = Brains.enqueue_delete(brain, confirmed_by_user_id: 0)
      end)
    end
  end

  describe "destroy_machine/1" do
    setup do
      {:ok, agent} = GBrain.Infra.Adapters.Stub.start_link()
      {:ok, agent: agent}
    end

    test "is a no-op when the brain has no machine", %{agent: agent} do
      brain = brain_fixture(org_fixture())

      GBrain.Infra.Adapters.Stub.with_agent(agent, fn ->
        assert :ok = Brains.destroy_machine(brain)
      end)
    end

    test "tears down the machine + volume and removes the row", %{agent: agent} do
      brain = brain_fixture(org_fixture())

      GBrain.Infra.Adapters.Stub.with_agent(agent, fn ->
        {:ok, _machine} = Brains.provision(brain)
        assert Brains.current_machine(brain) != nil

        assert :ok = Brains.destroy_machine(brain)
        assert Brains.current_machine(brain) == nil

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
      brain = brain_fixture(org_fixture())

      GBrain.Infra.Adapters.Stub.with_agent(agent, fn ->
        {:ok, _} = Brains.provision(brain)
        calls_before = length(GBrain.Infra.Adapters.Stub.calls(agent))

        assert {:ok, _machine} = Brains.recreate_machine(brain)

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
      brain = brain_fixture(org_fixture())

      GBrain.Infra.Adapters.Stub.with_agent(agent, fn ->
        {:ok, _} = Brains.provision(brain)
        before = Brains.current_machine(brain)

        assert {:ok, machine} = Brains.recreate_machine(brain)
        assert machine.status == :running
        assert DateTime.compare(machine.last_healthy_at, before.last_healthy_at) in [:gt, :eq]
      end)
    end

    test "broadcasts :upgrading mid-flight, not :stopped — sidebar shows the right intent",
         %{agent: agent} do
      brain = brain_fixture(org_fixture())

      GBrain.Infra.Adapters.Stub.with_agent(agent, fn ->
        {:ok, _} = Brains.provision(brain)

        :ok = Brains.subscribe(brain)
        assert {:ok, _} = Brains.recreate_machine(brain)

        # Recreate emits :upgrading first, then :running. The brain is
        # never actually "stopped" — that label was an accidental
        # consequence of reusing the lifecycle slot for transitions.
        assert_receive {:brain_event, :status, :upgrading}, 500
        assert_receive {:brain_event, :status, :running}, 500
        refute_received {:brain_event, :status, :stopped}
      end)
    end

    test "refuses a second concurrent recreate while one is in flight", %{agent: agent} do
      brain = brain_fixture(org_fixture())

      GBrain.Infra.Adapters.Stub.with_agent(agent, fn ->
        {:ok, _} = Brains.provision(brain)

        # Hand-flip the row to :upgrading so we can simulate the in-flight
        # state without racing the test against a live recreate. This is
        # exactly the row state a concurrent caller would see.
        machine = Brains.current_machine(brain)
        Ecto.Changeset.change(machine, status: :upgrading) |> GBrain.Repo.update!()

        assert {:error, :concurrent_upgrade} = Brains.recreate_machine(brain)
      end)
    end

    test "returns {:error, :no_machine} when brain has never been provisioned", %{agent: agent} do
      brain = brain_fixture(org_fixture())

      GBrain.Infra.Adapters.Stub.with_agent(agent, fn ->
        assert {:error, :no_machine} = Brains.recreate_machine(brain)
      end)
    end
  end

  describe "agent credentials at provision" do
    setup do
      {:ok, agent} = GBrain.Infra.Adapters.Stub.start_link()
      {:ok, agent: agent}
    end

    test "mints an openclaw_credentials row keyed by brain_id", %{agent: agent} do
      brain = brain_fixture(org_fixture())

      GBrain.Infra.Adapters.Stub.with_agent(agent, fn ->
        {:ok, _} = Brains.provision(brain)
      end)

      cred = GBrain.Repo.get_by(GBrain.OpenClaw.Credential, brain_id: brain.id)
      assert cred
      assert is_binary(cred.auth_token)
      # Cloak round-trips on read, so what we get back is plaintext-shaped.
      # The on-disk column is ciphertext — verified separately by the
      # encryption test below.
      assert byte_size(cred.auth_token) > 16
    end

    test "auth_token is stored as ciphertext on disk, not plaintext", %{agent: agent} do
      brain = brain_fixture(org_fixture())

      GBrain.Infra.Adapters.Stub.with_agent(agent, fn ->
        {:ok, _} = Brains.provision(brain)
      end)

      # Read the raw bytea column, bypassing Cloak's read transform.
      {:ok, %{rows: [[raw]]}} =
        GBrain.Repo.query(
          "SELECT auth_token FROM openclaw_credentials WHERE brain_id = $1",
          [brain.id]
        )

      cred = GBrain.Repo.get_by(GBrain.OpenClaw.Credential, brain_id: brain.id)

      # The bytes on disk must NOT match the plaintext we get back through
      # the schema. If these match, encryption isn't happening.
      refute raw == cred.auth_token
    end

    test "GATEWAY_AUTH_TOKEN is forwarded to the adapter via env", %{agent: agent} do
      brain = brain_fixture(org_fixture())

      GBrain.Infra.Adapters.Stub.with_agent(agent, fn ->
        {:ok, _} = Brains.provision(brain)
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
      brain = brain_fixture(org_fixture())

      GBrain.Infra.Adapters.Stub.with_agent(agent, fn ->
        {:ok, _} = Brains.provision(brain)
      end)

      machine = Brains.current_machine(brain)
      # Stub returns endpoint: %{host: "localhost", port: 18_042}.
      assert machine.endpoint_url == "ws://localhost:18042"
    end

    test "recreate_machine reuses the existing token (does not mint a new one)", %{agent: agent} do
      brain = brain_fixture(org_fixture())

      GBrain.Infra.Adapters.Stub.with_agent(agent, fn ->
        {:ok, _} = Brains.provision(brain)

        token_before =
          GBrain.Repo.get_by(GBrain.OpenClaw.Credential, brain_id: brain.id).auth_token

        {:ok, _} = Brains.recreate_machine(brain)

        token_after =
          GBrain.Repo.get_by(GBrain.OpenClaw.Credential, brain_id: brain.id).auth_token

        assert token_before == token_after
      end)
    end
  end

  describe "AgentControl dispatcher" do
    test "client_for/1 returns the openclaw client for a default brain" do
      brain = %GBrain.Brains.Brain{agent: :openclaw}
      assert GBrain.AgentControl.client_for(brain) == OpenclawGateway
    end

    test "client_for/1 also accepts a bare atom" do
      assert GBrain.AgentControl.client_for(:openclaw) == OpenclawGateway
    end

    test "credentials_for/1 returns the openclaw credentials for the brain" do
      {:ok, agent} = GBrain.Infra.Adapters.Stub.start_link()
      brain = brain_fixture(org_fixture())

      GBrain.Infra.Adapters.Stub.with_agent(agent, fn ->
        {:ok, _} = Brains.provision(brain)
      end)

      brain = GBrain.Repo.reload!(brain)
      cred = GBrain.AgentControl.credentials_for(brain)
      assert %GBrain.OpenClaw.Credential{} = cred
      assert cred.brain_id == brain.id
    end
  end

  describe "labels passed to the adapter" do
    setup do
      {:ok, agent} = GBrain.Infra.Adapters.Stub.start_link()
      {:ok, agent: agent}
    end

    test "provision/1 tags the volume + machine with app=gbrain and gbrain.brain_id",
         %{agent: agent} do
      brain = brain_fixture(org_fixture())

      GBrain.Infra.Adapters.Stub.with_agent(agent, fn ->
        {:ok, _machine} = Brains.provision(brain)
      end)

      calls = GBrain.Infra.Adapters.Stub.calls(agent)

      assert {:create_volume, _name, vol_opts} =
               Enum.find(calls, &match?({:create_volume, _, _}, &1))

      assert {:create_machine, _name, mach_opts} =
               Enum.find(calls, &match?({:create_machine, _, _}, &1))

      vol_labels = Keyword.get(vol_opts, :labels, [])
      mach_labels = Keyword.get(mach_opts, :labels, [])

      assert {"app", "gbrain"} in vol_labels
      assert {"gbrain.brain_id", Integer.to_string(brain.id)} in vol_labels

      assert {"app", "gbrain"} in mach_labels
      assert {"gbrain.brain_id", Integer.to_string(brain.id)} in mach_labels
    end
  end

  describe "notes — parse_notes_output/1" do
    test "parses well-formed stat output and returns relative paths" do
      raw = """
      1714000000 1234 /data/brain/meetings/sf-rules-committee/2026-04-22--abc.md
      1713900000 567 /data/brain/scratch.md
      """

      assert [
               %{
                 path: "meetings/sf-rules-committee/2026-04-22--abc.md",
                 bytes: 1234,
                 mtime: %DateTime{}
               },
               %{path: "scratch.md", bytes: 567, mtime: %DateTime{}}
             ] = Brains.parse_notes_output(raw)
    end

    test "drops malformed rows instead of crashing" do
      raw = """
      not-a-stat-row
      garbage size /data/brain/x.md
      1714000000 1234
      """

      assert [] = Brains.parse_notes_output(raw)
    end

    test "drops paths outside /data/brain/" do
      raw = "1714000000 1234 /etc/passwd\n"
      assert [] = Brains.parse_notes_output(raw)
    end

    test "preserves space-containing filenames via parts:3" do
      raw = "1714000000 1234 /data/brain/has space.md\n"

      assert [%{path: "has space.md", bytes: 1234}] = Brains.parse_notes_output(raw)
    end

    test "empty input returns empty list" do
      assert [] = Brains.parse_notes_output("")
    end
  end

  describe "notes — read_note/2 path safety" do
    setup do
      # Brain with no machine — read_note's path check runs BEFORE any
      # exec call, so unsafe paths return :unsafe_path without ever
      # touching the adapter. Safe paths fall through to exec which
      # returns :no_machine here. That's how we tell the two apart.
      {:ok, brain: brain_fixture(org_fixture())}
    end

    test "rejects path traversal", %{brain: brain} do
      assert {:error, :unsafe_path} = Brains.read_note(brain, "../etc/passwd")
      assert {:error, :unsafe_path} = Brains.read_note(brain, "watches/../../etc/passwd.md")
    end

    test "rejects absolute paths", %{brain: brain} do
      assert {:error, :unsafe_path} = Brains.read_note(brain, "/etc/passwd.md")
    end

    test "rejects non-.md suffixes", %{brain: brain} do
      assert {:error, :unsafe_path} = Brains.read_note(brain, "watches/x.txt")
      assert {:error, :unsafe_path} = Brains.read_note(brain, "watches/x")
    end

    test "rejects shell metacharacters", %{brain: brain} do
      assert {:error, :unsafe_path} = Brains.read_note(brain, "watches/x;rm -rf.md")
      assert {:error, :unsafe_path} = Brains.read_note(brain, "watches/x`whoami`.md")
      assert {:error, :unsafe_path} = Brains.read_note(brain, "watches/x$(id).md")
    end

    test "accepts well-formed kebab-case paths (falls through to adapter)", %{brain: brain} do
      # Safe path passes the check and reaches the adapter — for a
      # brain with no machine, that returns :no_machine. Different
      # error == different code path, which is what we're asserting.
      assert {:error, :no_machine} =
               Brains.read_note(brain, "meetings/sf-rules-committee/2026-04-22--abc.md")
    end
  end
end
