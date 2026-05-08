defmodule GBrain.Workers.ProvisionHarnessTest do
  use GBrain.DataCase, async: false

  import GBrain.TestHelpers

  alias GBrain.Harnesses
  alias GBrain.Infra.Adapters.Stub
  alias GBrain.Workers.ProvisionHarness

  setup do
    {:ok, agent} = Stub.start_link()
    {:ok, agent: agent}
  end

  test "provisions a brain via the configured adapter", %{agent: agent} do
    harness = harness_fixture(org_fixture())

    Stub.with_agent(agent, fn ->
      assert :ok = perform_job(ProvisionHarness, %{"harness_id" => harness.id})
    end)

    machine = Harnesses.current_machine(harness)
    assert machine != nil
    assert machine.status == :running

    calls = Stub.calls(agent)
    assert {:create_volume, _, _} = Enum.find(calls, &match?({:create_volume, _, _}, &1))
    assert {:create_machine, _, _} = Enum.find(calls, &match?({:create_machine, _, _}, &1))
  end

  test "is idempotent — second run is a no-op when machine already running", %{agent: agent} do
    harness = harness_fixture(org_fixture())

    Stub.with_agent(agent, fn ->
      :ok = perform_job(ProvisionHarness, %{"harness_id" => harness.id})
      first_calls = length(Stub.calls(agent))

      :ok = perform_job(ProvisionHarness, %{"harness_id" => harness.id})
      assert length(Stub.calls(agent)) == first_calls
    end)
  end

  test "errors out cleanly when the brain doesn't exist" do
    assert {:error, _} = perform_job(ProvisionHarness, %{"harness_id" => 99_999_999})
  end

  defp perform_job(worker, args) do
    job = %Oban.Job{args: args}
    worker.perform(job)
  end
end
