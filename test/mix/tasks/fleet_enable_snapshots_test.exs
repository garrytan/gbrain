defmodule Mix.Tasks.Gbrain.Fleet.EnableSnapshotsTest do
  use GBrain.DataCase, async: false

  alias GBrain.Infra.Adapters.Stub
  alias GBrain.Machines
  alias Mix.Tasks.Gbrain.Fleet.EnableSnapshots

  setup do
    {:ok, agent} = Stub.start_link()
    {:ok, agent: agent}
  end

  describe "run/1" do
    test "empty fleet → 'results across 0 volume(s)'", %{agent: agent} do
      out =
        Stub.with_agent(agent, fn ->
          ExUnit.CaptureIO.capture_io(fn ->
            Mix.shell(Mix.Shell.IO)
            EnableSnapshots.run([])
          end)
        end)

      assert out =~ "results across 0 volume"
      assert out =~ "done"
    end

    test "with live Fly volumes → summarizes the per-row outcome", %{agent: agent} do
      Stub.with_agent(agent, fn ->
        {:ok, m1} = Machines.create(%{adapter: :fly, status: :running})

        {:ok, _} =
          Machines.upsert_fly_detail(%{
            machine_id: m1.id,
            app_name: "gbrain-app-#{m1.id}",
            fly_machine_id: "fm-#{m1.id}",
            volume_id: "vol-aaa"
          })

        out =
          ExUnit.CaptureIO.capture_io(fn ->
            Mix.shell(Mix.Shell.IO)
            EnableSnapshots.run([])
          end)

        assert out =~ "results across 1 volume"
        assert out =~ "desired retention"
      end)
    end

    test "--dry-run reports the plan without calling the adapter", %{agent: agent} do
      Stub.with_agent(agent, fn ->
        {:ok, m1} = Machines.create(%{adapter: :fly, status: :running})

        {:ok, _} =
          Machines.upsert_fly_detail(%{
            machine_id: m1.id,
            app_name: "gbrain-app-#{m1.id}",
            fly_machine_id: "fm-#{m1.id}",
            volume_id: "vol-aaa"
          })

        out =
          ExUnit.CaptureIO.capture_io(fn ->
            Mix.shell(Mix.Shell.IO)
            EnableSnapshots.run(["--dry-run"])
          end)

        assert out =~ "dry-run"
        assert out =~ "vol-aaa"
        # No changes were actually applied via the adapter.
        refute Enum.any?(Stub.calls(agent), &match?({:update_volume, _, _}, &1))
      end)
    end

    test "--retention overrides the default", %{agent: agent} do
      Stub.with_agent(agent, fn ->
        {:ok, m1} = Machines.create(%{adapter: :fly, status: :running})

        {:ok, _} =
          Machines.upsert_fly_detail(%{
            machine_id: m1.id,
            app_name: "gbrain-app-#{m1.id}",
            fly_machine_id: "fm-#{m1.id}",
            volume_id: "vol-aaa"
          })

        ExUnit.CaptureIO.capture_io(fn ->
          Mix.shell(Mix.Shell.IO)
          EnableSnapshots.run(["--retention", "30"])
        end)

        # The stub records every adapter call; assert the explicit
        # 30-day retention reached update_volume verbatim.
        assert Enum.any?(Stub.calls(agent), fn
                 {:update_volume, "vol-aaa", opts} -> opts[:snapshot_retention] == 30
                 _ -> false
               end)
      end)
    end
  end
end
