defmodule GBrain.MachinesExtraTest do
  @moduledoc """
  Coverage for the `GBrain.Machines` public functions not exercised by
  the main `MachinesTest`. Each function below is DB-driven —
  fixtures + direct call, no stubbing required.
  """

  use GBrain.DataCase, async: true
  import GBrain.TestHelpers

  alias GBrain.Machines
  alias GBrain.Machines.{Machine, RecoveryAttempt}

  describe "get_by_external_id/1" do
    test "returns the machine when an external_id matches" do
      m = machine_fixture(external_id: "ext_abc")
      assert %Machine{id: id, external_id: "ext_abc"} = Machines.get_by_external_id("ext_abc")
      assert id == m.id
    end

    test "returns nil when no machine has that external_id" do
      _ = machine_fixture(external_id: "ext_abc")
      assert Machines.get_by_external_id("does-not-exist") == nil
    end
  end

  describe "adapter_name/1" do
    test "always renders as gbrain-machine-<id>" do
      m = machine_fixture()
      assert Machines.adapter_name(m) == "gbrain-machine-#{m.id}"
    end
  end

  describe "adapter_opts_for/1" do
    test "Fly adapter → [app_name: gbrain-app-<id>]" do
      m = machine_fixture(adapter: :fly)
      assert [app_name: "gbrain-app-" <> _] = Machines.adapter_opts_for(m)
    end

    test "Docker adapter → []" do
      m = machine_fixture(adapter: :docker)
      assert Machines.adapter_opts_for(m) == []
    end
  end

  describe "store_image_ref/2" do
    test "writes the image_ref column" do
      m = machine_fixture()

      assert {:ok, %Machine{image_ref: "registry.fly.io/runtime:abc"}} =
               Machines.store_image_ref(m, "registry.fly.io/runtime:abc")
    end

    test "accepts nil to clear" do
      m = machine_fixture()
      {:ok, m} = Machines.store_image_ref(m, "registry.fly.io/runtime:abc")
      assert {:ok, %Machine{image_ref: nil}} = Machines.store_image_ref(m, nil)
    end
  end

  describe "store_resource_spec/2" do
    test "writes fly_size + memory_mb + volume_gb" do
      m = machine_fixture()

      assert {:ok, %Machine{fly_size: "shared-cpu-2x", memory_mb: 4096, volume_gb: 10}} =
               Machines.store_resource_spec(m, %{
                 fly_size: "shared-cpu-2x",
                 memory_mb: 4096,
                 volume_gb: 10
               })
    end

    test "normalizes legacy :size key to :fly_size" do
      m = machine_fixture()

      assert {:ok, %Machine{fly_size: "shared-cpu-4x"}} =
               Machines.store_resource_spec(m, %{size: "shared-cpu-4x"})
    end

    test "partial spec updates only the specified fields" do
      m = machine_fixture()
      {:ok, m} = Machines.store_resource_spec(m, %{memory_mb: 2048, volume_gb: 5})
      {:ok, m} = Machines.store_resource_spec(m, %{memory_mb: 4096})

      # memory_mb updated, volume_gb preserved from the previous write.
      assert m.memory_mb == 4096
      assert m.volume_gb == 5
    end
  end

  describe "store_endpoint_url/2" do
    test "renders ws://host:port and writes endpoint_url" do
      m = machine_fixture()

      assert {:ok, %Machine{endpoint_url: "ws://gbrain-app-42.flycast:18789"}} =
               Machines.store_endpoint_url(m, %{host: "gbrain-app-42.flycast", port: 18_789})
    end
  end

  describe "endpoint/1" do
    test "{:error, :no_machine} when harness has no machine attached" do
      h = harness_fixture(org_fixture())
      assert {:error, :no_machine} = Machines.endpoint(h)
    end

    test "{:error, :no_endpoint_url} when machine exists but endpoint isn't set" do
      h = harness_fixture(org_fixture())
      {h, _m} = with_machine(h)
      assert {:error, :no_endpoint_url} = Machines.endpoint(h)
    end

    test "{:ok, machine} once endpoint_url is populated" do
      h = harness_fixture(org_fixture())
      {h, m} = with_machine(h)
      {:ok, _} = Machines.store_endpoint_url(m, %{host: "x", port: 1})

      assert {:ok, %Machine{}} = Machines.endpoint(h)
    end
  end

  describe "recovery attempt lifecycle" do
    setup do
      h = harness_fixture(org_fixture())
      {_h, m} = with_machine(h)
      %{machine: m}
    end

    test "latest_recovery_attempt/1 returns nil before any attempt", %{machine: m} do
      assert Machines.latest_recovery_attempt(m) == nil
      assert Machines.latest_recovery_attempt(m.id) == nil
    end

    test "start_recovery_attempt + finish_recovery_attempt(:ok)", %{machine: m} do
      {:ok, attempt} = Machines.start_recovery_attempt(m, 1, "restart")
      assert %RecoveryAttempt{action: "restart", attempt_count: 1, result: nil} = attempt

      {:ok, finished} = Machines.finish_recovery_attempt(attempt, :ok)
      assert finished.result == "ok"
      assert finished.finished_at
    end

    test "finish_recovery_attempt({:error, reason}) records the reason", %{machine: m} do
      {:ok, attempt} = Machines.start_recovery_attempt(m, 2, "recreate_machine")
      {:ok, finished} = Machines.finish_recovery_attempt(attempt, {:error, :timeout})

      assert finished.result == "error"
      assert finished.reason =~ "timeout"
    end

    test "latest_recovery_attempt returns the most recent row", %{machine: m} do
      {:ok, _first} = Machines.start_recovery_attempt(m, 1, "restart")
      {:ok, second} = Machines.start_recovery_attempt(m, 2, "recreate_machine")

      latest = Machines.latest_recovery_attempt(m)
      assert latest.id == second.id
    end
  end

  describe "health_map_for/1" do
    test "returns empty map for an empty list" do
      assert Machines.health_map_for([]) == %{}
    end

    test "fetches health rows keyed by machine_id" do
      h1 = harness_fixture(org_fixture())
      h2 = harness_fixture(org_fixture())
      {_, m1} = with_machine(h1)
      {_, m2} = with_machine(h2)

      {:ok, _} =
        Machines.upsert_health(m1, %{status: :healthy, layer: :app, reason: "ok"})

      {:ok, _} =
        Machines.upsert_health(m2, %{status: :degraded, layer: :app, reason: "bad"})

      result = Machines.health_map_for([m1, m2])
      assert result[m1.id].status == :healthy
      assert result[m2.id].status == :degraded
    end

    test "ids without health rows are absent (not nil) in the map" do
      h = harness_fixture(org_fixture())
      {_, m} = with_machine(h)
      # No upsert_health — machine has no row.

      assert Machines.health_map_for([m.id]) == %{}
    end
  end

  describe "topic helpers" do
    test "health_topic uses machine_id" do
      assert Machines.health_topic(42) == "machine_health:42"
    end

    test "recovery_topic uses machine_id" do
      assert Machines.recovery_topic(42) == "machine_recovery:42"
    end
  end
end
