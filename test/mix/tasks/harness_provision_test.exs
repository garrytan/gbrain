defmodule Mix.Tasks.Gbrain.Harness.ProvisionTest do
  @moduledoc """
  Mix-task surface tests for `mix gbrain.harness.provision`.

  This task spins up a comp brain in any env without going
  through Stripe — used internally for testing + demo harnesses.
  Tests cover both Mix.raise bail branches and the happy path
  (user / org / harness rows + Oban job enqueued).
  """
  use GBrain.DataCase, async: false
  use Oban.Testing, repo: GBrain.Repo

  import ExUnit.CaptureIO

  alias GBrain.Accounts.User
  alias GBrain.Harnesses.Entitlement
  alias GBrain.Harnesses.Harness
  alias GBrain.Repo
  alias GBrain.Workers.ProvisionHarness
  alias Mix.Tasks.Gbrain.Harness.Provision

  setup do
    prior = %{
      email: System.get_env("EMAIL"),
      name: System.get_env("NAME"),
      plan: System.get_env("PLAN")
    }

    on_exit(fn ->
      for {k, v} <- [{"EMAIL", prior.email}, {"NAME", prior.name}, {"PLAN", prior.plan}] do
        if v, do: System.put_env(k, v), else: System.delete_env(k)
      end
    end)

    :ok
  end

  describe "run/1" do
    test "missing EMAIL → Mix.raise" do
      System.delete_env("EMAIL")

      assert_raise Mix.Error, ~r/Pass EMAIL=/, fn ->
        Provision.run([])
      end
    end

    test "empty EMAIL → Mix.raise" do
      System.put_env("EMAIL", "")

      assert_raise Mix.Error, ~r/Pass EMAIL=/, fn ->
        Provision.run([])
      end
    end

    test "unknown PLAN → Mix.raise listing valid plans" do
      System.put_env("EMAIL", unique_email())
      System.put_env("PLAN", "no-such-plan")

      assert_raise Mix.Error, ~r/Unknown PLAN=no-such-plan/, fn ->
        capture_io(fn -> Provision.run([]) end)
      end
    end

    test "happy path: creates user + org + harness + entitlement + Oban job" do
      email = unique_email()
      System.put_env("EMAIL", email)
      System.delete_env("NAME")
      System.delete_env("PLAN")

      out =
        capture_io(fn ->
          Mix.shell(Mix.Shell.IO)
          Provision.run([])
        end)

      # User row created.
      user = Repo.get_by!(User, email: email)

      # Harness row + comp entitlement (no Stripe subscription id).
      harness = Repo.one!(from(h in Harness, order_by: [desc: h.id], limit: 1))
      ent = Repo.get_by!(Entitlement, harness_id: harness.id)
      assert ent.stripe_subscription_id == nil
      assert ent.plan_id == "explorer"

      # Oban job queued for THIS harness.
      [job] = all_enqueued(worker: ProvisionHarness)
      assert job.args["harness_id"] == harness.id

      # Visible progress lines (so a refactor that silently drops a
      # status print fails the test).
      assert out =~ "user: #{user.email}"
      assert out =~ "harness:"
      assert out =~ "entitlement: comp plan=explorer"
      assert out =~ "queued provision job"
    end

    test "reuses default plan ('explorer') when PLAN not set" do
      email = unique_email()
      System.put_env("EMAIL", email)
      System.delete_env("PLAN")

      capture_io(fn -> Provision.run([]) end)

      harness = Repo.one!(from(h in Harness, order_by: [desc: h.id], limit: 1))
      ent = Repo.get_by!(Entitlement, harness_id: harness.id)
      assert ent.plan_id == "explorer"
    end

    test "honors NAME env" do
      email = unique_email()
      System.put_env("EMAIL", email)
      System.put_env("NAME", "Custom Brain Name")

      capture_io(fn -> Provision.run([]) end)

      harness = Repo.one!(from(h in Harness, order_by: [desc: h.id], limit: 1))
      assert harness.name == "Custom Brain Name"
    end
  end

  defp unique_email do
    "test-#{System.unique_integer([:positive])}@example.com"
  end
end
