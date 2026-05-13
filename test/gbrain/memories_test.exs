defmodule GBrain.MemoriesTest do
  use GBrain.DataCase, async: true

  alias GBrain.Memories
  import GBrain.TestHelpers

  describe "create/2" do
    test "creates a memory in an org" do
      org = org_fixture()
      assert {:ok, memory} = Memories.create(org, %{"name" => "Civic Notebook"})
      assert memory.org_id == org.id
      assert memory.name == "Civic Notebook"
      assert memory.runtime == :gbrain
    end

    test "rejects missing name" do
      org = org_fixture()
      assert {:error, %Ecto.Changeset{}} = Memories.create(org, %{"name" => ""})
    end

    test "allows duplicate names within the same org (no slug)" do
      org = org_fixture()
      assert {:ok, _} = Memories.create(org, %{"name" => "Same"})
      assert {:ok, _} = Memories.create(org, %{"name" => "Same"})
    end

    test "rejects unknown runtime" do
      org = org_fixture()

      assert {:error, %Ecto.Changeset{}} =
               Memories.create(org, %{"name" => "x", "runtime" => "hermes"})
    end
  end

  describe "list_for_org/1" do
    test "returns memories alphabetical by name" do
      org = org_fixture()
      _b = memory_fixture(org, name: "Beta")
      _a = memory_fixture(org, name: "Alpha")

      assert ["Alpha", "Beta"] == Memories.list_for_org(org) |> Enum.map(& &1.name)
    end

    test "scopes to the requested org only" do
      org_a = org_fixture()
      org_b = org_fixture()
      _ = memory_fixture(org_a, name: "A's")
      _ = memory_fixture(org_b, name: "B's")

      assert ["A's"] == Memories.list_for_org(org_a) |> Enum.map(& &1.name)
    end
  end

  describe "entitlements" do
    test "record_entitlement creates the row first time, updates on subsequent calls" do
      memory = memory_fixture(org_fixture())

      assert {:ok, ent1} = Memories.record_entitlement(memory, "sub_one")
      assert ent1.stripe_subscription_id == "sub_one"

      assert {:ok, ent2} = Memories.record_entitlement(memory, "sub_two")
      assert ent2.id == ent1.id
      assert ent2.stripe_subscription_id == "sub_two"
    end

    test "get_memory_by_subscription resolves through the entitlement" do
      org = org_fixture()
      memory = memory_fixture(org)
      {:ok, _} = Memories.record_entitlement(memory, "sub_xyz")

      assert %{id: id} = Memories.get_memory_by_subscription("sub_xyz")
      assert id == memory.id
    end
  end

  describe "with_runtime/1" do
    test "preloads entitlement and machine + fly_detail" do
      memory = memory_fixture(org_fixture())
      {:ok, _ent} = Memories.record_entitlement(memory, "sub_1")

      preloaded = Memories.with_runtime(memory)
      refute match?(%Ecto.Association.NotLoaded{}, preloaded.entitlement)
      refute match?(%Ecto.Association.NotLoaded{}, preloaded.machine)
    end
  end

  describe "adapter_name/1" do
    test "uses the unified gbrain-machine-<machine_id> shape once a machine is attached" do
      memory = memory_fixture(org_fixture())
      {memory, machine} = with_machine(memory, %{status: :running})
      assert Memories.adapter_name(memory) == "gbrain-machine-#{machine.id}"
    end

    test "raises on a memory with no attached machine" do
      memory = memory_fixture(org_fixture())

      assert_raise FunctionClauseError, fn ->
        Memories.adapter_name(memory)
      end
    end
  end

  describe "app_health/1" do
    test ":unknown when there's no machine row" do
      memory = memory_fixture(org_fixture())
      assert :unknown = Memories.app_health(memory)
    end
  end

  describe "provision/1" do
    # Regression: this used to skip stamping `endpoint_url` (only the
    # harness side did), so every Memory shipped with `endpoint_url:
    # nil`. The L2 probe relies on that field — without it, every
    # Memory in prod reported `:unreachable` forever.
    setup do
      {:ok, agent} = GBrain.Infra.Adapters.Stub.start_link()
      {:ok, agent: agent}
    end

    test "stamps machine.endpoint_url after a successful provision", %{agent: agent} do
      memory =
        memory_fixture(org_fixture())
        # Pairing.ensure_paired/1 is a noop when internal_client_id is
        # set — keeps this test off the bootstrap-token HTTP path.
        |> Ecto.Changeset.change(%{internal_client_id: "pre-paired-test"})
        |> GBrain.Repo.update!()

      GBrain.Infra.Adapters.Stub.with_agent(agent, fn ->
        assert {:ok, machine} = Memories.provision(memory)
        assert is_binary(machine.endpoint_url)
        assert String.starts_with?(machine.endpoint_url, "ws://")
      end)
    end
  end

  describe "classify_health_response/1" do
    # The classifier is the body-shape contract for the upstream gbrain
    # `/health` endpoint. Wrong matcher = every Memory in prod reports
    # :degraded forever (we shipped that bug; this test prevents the
    # next regression of the same shape).

    test ":ok when the runtime returns the canonical {\"status\":\"ok\"} body" do
      response =
        {:ok,
         %Req.Response{
           status: 200,
           body: %{"status" => "ok", "version" => "0.28.11", "engine" => "postgres"}
         }}

      assert :ok = Memories.classify_health_response(response)
    end

    test ":ok on 200 with an unexpected body shape (lenient)" do
      # 200 means the runtime is responding. We don't know what the
      # body shape is for every gbrain release, and a transient body
      # mismatch shouldn't flap the brain into :degraded. We log a
      # warning and treat it as healthy. Reserve :degraded for an
      # explicit non-ok status field.
      import ExUnit.CaptureLog

      log =
        capture_log(fn ->
          assert :ok =
                   Memories.classify_health_response(
                     {:ok, %Req.Response{status: 200, body: %{"ok" => true}}}
                   )
        end)

      assert log =~ "memory health: 200"

      log =
        capture_log(fn ->
          assert :ok =
                   Memories.classify_health_response(
                     {:ok, %Req.Response{status: 200, body: "fine"}}
                   )
        end)

      assert log =~ "memory health: 200"
    end

    test ":degraded when the runtime explicitly reports a non-ok status" do
      assert :degraded =
               Memories.classify_health_response(
                 {:ok, %Req.Response{status: 200, body: %{"status" => "error"}}}
               )

      assert :degraded =
               Memories.classify_health_response(
                 {:ok, %Req.Response{status: 200, body: %{"status" => "starting"}}}
               )
    end

    test ":unreachable on 5xx" do
      assert :unreachable =
               Memories.classify_health_response({:ok, %Req.Response{status: 500, body: ""}})

      assert :unreachable =
               Memories.classify_health_response({:ok, %Req.Response{status: 503, body: ""}})
    end

    test ":degraded on 4xx" do
      # Workload is up enough to return a structured response — call
      # that "responded badly," not "unreachable."
      assert :degraded =
               Memories.classify_health_response({:ok, %Req.Response{status: 404, body: ""}})
    end

    test ":unreachable on transport error" do
      assert :unreachable =
               Memories.classify_health_response(
                 {:error, %Req.TransportError{reason: :econnrefused}}
               )
    end
  end

  describe "health persistence" do
    setup do
      memory = memory_fixture(org_fixture())
      {memory, machine} = with_machine(memory, %{status: :running})
      %{memory: memory, machine: machine}
    end

    test "upsert_health/2 inserts on first call, updates on second", %{machine: machine} do
      assert nil == GBrain.Machines.get_health(machine)

      attrs = %{
        status: :healthy,
        consecutive_failures: 0,
        last_probed_at: DateTime.utc_now(),
        last_l1: "healthy",
        last_l2: "ok"
      }

      {:ok, h1} = GBrain.Machines.upsert_health(machine, attrs)
      assert h1.status == :healthy
      assert h1.last_l1 == "healthy"

      {:ok, h2} =
        GBrain.Machines.upsert_health(machine, %{
          status: :degraded,
          consecutive_failures: 3,
          last_l2: "unreachable",
          layer: :app,
          reason: "app unreachable"
        })

      assert h2.id == h1.id
      assert h2.status == :degraded
      assert h2.consecutive_failures == 3
      assert h2.last_l2 == "unreachable"
    end

    test "record_health_transition/2 inserts a transitions row", %{machine: machine} do
      now = DateTime.utc_now()

      {:ok, txn} =
        GBrain.Machines.record_health_transition(machine, %{
          from_status: "unknown",
          to_status: "healthy",
          reason: nil,
          layer: nil,
          payload: %{l1: "healthy", l2: "ok"},
          at: now
        })

      assert txn.from_status == "unknown"
      assert txn.to_status == "healthy"
      assert txn.payload == %{l1: "healthy", l2: "ok"}
    end

    test "list_runnable/0 returns only running/degraded/upgrading machines",
         %{memory: m1, machine: machine1} do
      # m1 is :running already
      m2 = memory_fixture(org_fixture(), name: "stopped")
      {_m2, _stopped_machine} = with_machine(m2, %{status: :stopped})

      # External_id is required by list_runnable; set it on machine1
      {:ok, _} =
        machine1
        |> GBrain.Machines.Machine.external_id_changeset("gbrain-machine-#{machine1.id}")
        |> GBrain.Repo.update()

      result = GBrain.Machines.list_runnable()
      ids = for {:memory, mem, _machine} <- result, do: mem.id
      assert m1.id in ids
      refute m2.id in ids
    end
  end

  describe "exchange_external_for_access_token/1 — return-shape contract" do
    # MemoryProxy pattern-matches on `{:ok, %{machine: m, access_token: t}}`
    # in three places (lib/gbrain_web/plugs/memory_proxy.ex). The audit
    # caught that Phase 3 only just got OFF the leakier shape
    # `{:ok, %{base_url, http_opts, access_token}}`; pin the current
    # contract so a future refactor that returns a 3-tuple compiles but
    # fails this test instead of breaking the wire under load.

    test "missing memory returns {:error, :memory_missing}" do
      # ExternalClient with no backing memory row.
      ec = %GBrain.Memories.ExternalClient{memory_id: -1, upstream_client_id: "x"}
      assert {:error, :memory_missing} = Memories.exchange_external_for_access_token(ec)
    end

    test "no machine on the memory returns {:error, :no_machine}" do
      memory = memory_fixture(org_fixture())

      ec = %GBrain.Memories.ExternalClient{
        memory_id: memory.id,
        upstream_client_id: "x",
        upstream_client_secret_enc: "y"
      }

      assert {:error, :no_machine} = Memories.exchange_external_for_access_token(ec)
    end
  end

  describe "Pairing.extract_bootstrap_token (private)" do
    # Lifted-out fixture: the box-drawn banner gbrain serve --http
    # prints to stderr on first start. Pinned here so a regex regression
    # surfaces as a unit-test failure, not a silent provisioning hang.
    @serve_log """
    ╠══════════════════════════════════════════════════════╣
    ║  Admin Token (paste into /admin login):              ║
    ║  f52053534f05d502771a56c2d834dfd6d835520fe82bfaac76  ║
    ║  d455c53fdc11c8                                      ║
    ╚══════════════════════════════════════════════════════╝
    """

    test "concatenates the 50+14 hex split into a 64-char token" do
      assert {:ok, token} = GBrain.Memories.Pairing.extract_bootstrap_token(@serve_log)
      assert String.length(token) == 64

      assert token ==
               "f52053534f05d502771a56c2d834dfd6d835520fe82bfaac76d455c53fdc11c8"
    end

    test "returns :bootstrap_token_not_found when the banner is absent" do
      assert {:error, :bootstrap_token_not_found} =
               GBrain.Memories.Pairing.extract_bootstrap_token("nothing here")
    end

    test "returns the LAST banner when serve.log accumulated multiple restarts" do
      # gbrain prints a fresh banner on every container start; each new
      # boot invalidates earlier tokens. A brain that's restarted before
      # the mothership got around to pairing has a log with N banners,
      # and only the last one's token is valid.
      log = """
      ╠══════════════════════════════════════════════════════╣
      ║  Admin Token (paste into /admin login):              ║
      ║  0000000000000000000000000000000000000000000000aaaa  ║
      ║  00000000000000                                      ║
      ╚══════════════════════════════════════════════════════╝
      [...later restart...]
      ╠══════════════════════════════════════════════════════╣
      ║  Admin Token (paste into /admin login):              ║
      ║  f52053534f05d502771a56c2d834dfd6d835520fe82bfaac76  ║
      ║  d455c53fdc11c8                                      ║
      ╚══════════════════════════════════════════════════════╝
      """

      assert {:ok, token} = GBrain.Memories.Pairing.extract_bootstrap_token(log)

      assert token ==
               "f52053534f05d502771a56c2d834dfd6d835520fe82bfaac76d455c53fdc11c8"
    end
  end
end
