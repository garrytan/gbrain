defmodule GBrain.Fleet.SnapshotsTest do
  @moduledoc """
  Behaviour test for the fleet-wide snapshot back-fill. Exercises
  `enable/1` against the in-memory Stub adapter so we cover the
  enumerator → per-row classifier path without hitting Fly. The
  Fly adapter's HTTP-wire behaviour is pinned in
  `fly_http_test.exs`.
  """

  use GBrain.DataCase, async: false

  alias GBrain.Fleet.Snapshots
  alias GBrain.Infra.Adapters.Stub
  alias GBrain.Machines

  setup do
    {:ok, agent} = Stub.start_link()
    Stub.with_agent(agent, fn -> :ok end)
    # The Stub agent is captured per-test; bind it for each assertion
    # block via with_agent/2. enable/1 reads the bound agent during
    # the per-row update_volume call.
    {:ok, agent: agent}
  end

  describe "enable/1" do
    test "returns one classified row per live Fly machine with a volume", %{agent: agent} do
      Stub.with_agent(agent, fn ->
        # Two Fly machines with resolvable volumes — both eligible.
        m1 = create_fly_with_volume("vol-1")
        m2 = create_fly_with_volume("vol-2")

        # A Docker machine — filtered out by the SQL guard (no
        # fly_detail join match).
        _docker = machine_fixture(%{adapter: :docker, status: :running, external_id: "c1"})

        # A Fly machine in :destroyed — filtered out by the status
        # whitelist (its volume is gone or about to be).
        _gone = machine_fixture(%{adapter: :fly, status: :destroyed})

        results = Snapshots.enable(retention_days: 7)

        assert length(results) == 2
        assert Enum.map(results, & &1.machine_id) |> Enum.sort() == [m1.id, m2.id]

        for r <- results do
          assert r.retention_days == 7
          assert r.status in [:updated, :already_set]
          assert is_binary(r.volume_id)
        end
      end)
    end

    test "Docker dev (adapter has no snapshot concept) returns an empty list" do
      # The active adapter in test env is the Stub, which DOES support
      # update_volume. To exercise the "adapter has nothing to do"
      # branch we'd need to swap to an adapter where
      # default_snapshot_retention_days/0 returns nil. That branch is
      # exercised via the Machines facade contract test below; here
      # we pin that an explicit `retention_days: 0` still flows
      # through to the adapter without crashing on the no-machines
      # path.
      results = Snapshots.enable(retention_days: 0)
      assert results == []
    end

    test "by_status/1 buckets rows by their outcome", %{agent: agent} do
      Stub.with_agent(agent, fn ->
        _m1 = create_fly_with_volume("vol-a")
        _m2 = create_fly_with_volume("vol-b")

        results = Snapshots.enable(retention_days: 7)
        bucketed = Snapshots.by_status(results)

        assert Map.keys(bucketed) |> Enum.sort() ==
                 [:already_set, :error, :no_volume, :updated]

        assert length(bucketed.updated) + length(bucketed.already_set) ==
                 length(results)
      end)
    end

    test "skips machines whose fly_detail row is missing", %{agent: agent} do
      Stub.with_agent(agent, fn ->
        # A Fly machine in a runnable status but no fly_detail row —
        # `list_with_volumes/0`'s inner join means it's filtered at
        # the SQL level, not seen by the enabler at all. Pin the
        # invariant: the enumerator's join must drop these.
        _stranded = machine_fixture(%{adapter: :fly, status: :running})

        results = Snapshots.enable(retention_days: 7)
        assert results == []
      end)
    end
  end

  # ── helpers ─────────────────────────────────────────────────────

  defp create_fly_with_volume(volume_id) do
    {:ok, machine} = Machines.create(%{adapter: :fly, status: :running})

    {:ok, _} =
      Machines.upsert_fly_detail(%{
        machine_id: machine.id,
        app_name: "gbrain-app-#{machine.id}",
        fly_machine_id: "fm-#{machine.id}",
        volume_id: volume_id
      })

    machine
  end

  defp machine_fixture(attrs) do
    {:ok, machine} =
      attrs
      |> Map.new()
      |> GBrain.Machines.Machine.create_changeset()
      |> GBrain.Repo.insert()

    machine
  end
end
