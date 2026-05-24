defmodule GBrain.Workers.ProvisionHarnessTest do
  use GBrain.DataCase, async: false

  import GBrain.TestHelpers
  import Swoosh.TestAssertions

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

  describe "post-provision welcome email" do
    test "sends to the org's payor — and CCs the team — when the entitlement carries a Stripe subscription",
         %{agent: agent} do
      payor = user_fixture(%{email: "payor@example.com"})
      org = org_fixture(%{creator: payor})
      harness = harness_fixture(org, %{name: "Civic Watch"})

      {:ok, _ent} = Harnesses.record_entitlement(harness, "sub_test_123", "explorer")

      Stub.with_agent(agent, fn ->
        assert :ok = perform_job(ProvisionHarness, %{"harness_id" => harness.id})
      end)

      assert_email_sent(fn email ->
        assert email.to == [{"", "payor@example.com"}]
        assert email.cc == [{"", "everybody@overton.xyz"}]
        assert email.text_body =~ "Civic Watch"
      end)
    end

    test "does NOT send for harnesses without a stripe_subscription_id (comp / admin grants)",
         %{agent: agent} do
      # Default harness_fixture creates no entitlement at all — comp /
      # admin brains hit this shape; also covers entitlement-with-nil
      # subscription on the same branch.
      harness = harness_fixture(org_fixture())

      Stub.with_agent(agent, fn ->
        assert :ok = perform_job(ProvisionHarness, %{"harness_id" => harness.id})
      end)

      refute_email_sent()
    end

    test "idempotent: second worker run (machine already :running) does NOT re-send",
         %{agent: agent} do
      payor = user_fixture(%{email: "payor2@example.com"})
      org = org_fixture(%{creator: payor})
      harness = harness_fixture(org)
      {:ok, _ent} = Harnesses.record_entitlement(harness, "sub_idem_456", "explorer")

      Stub.with_agent(agent, fn ->
        assert :ok = perform_job(ProvisionHarness, %{"harness_id" => harness.id})
        assert_email_sent(fn email -> assert email.to == [{"", "payor2@example.com"}] end)

        # Second run: machine is :running, worker short-circuits BEFORE
        # the email branch. Inbox should be empty for the email assertion.
        assert :ok = perform_job(ProvisionHarness, %{"harness_id" => harness.id})
        refute_email_sent()
      end)
    end
  end

  defp perform_job(worker, args) do
    job = %Oban.Job{args: args}
    worker.perform(job)
  end
end
