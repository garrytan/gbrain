defmodule GBrain.HarnessesProvisionChainTest do
  @moduledoc """
  End-to-end provision/1 with-chain test. The existing harnesses_test
  covers individual stages (credentials, recreate, delete, etc.) but
  doesn't assert that EVERY stage fires + writes its expected side
  effects on a single happy-path run.

  This pin catches:
    - A stage going missing from the with-chain
    - A stage running but skipping its side effect (e.g. silent log
      drop, transition not written)
    - The terminal log_persistent("Your brain is ready") that the UI
      uses to flip "provisioning" → "running"
  """

  use GBrain.DataCase, async: false

  alias GBrain.Harnesses
  alias GBrain.Harnesses.OpenClaw.Credential
  alias GBrain.Machines.{Machine, Transition}
  alias GBrain.Repo

  import GBrain.TestHelpers
  import Ecto.Query

  setup do
    {:ok, agent} = GBrain.Infra.Adapters.Stub.start_link()
    {:ok, agent: agent}
  end

  describe "provision/1 — full happy-path chain" do
    test "every stage runs + writes its expected side effect", %{agent: agent} do
      harness = harness_fixture(org_fixture())

      GBrain.Infra.Adapters.Stub.with_agent(agent, fn ->
        assert {:ok, %Machine{} = machine} = Harnesses.provision(harness)

        # 1. Machine row attached to the harness with a running status.
        reloaded = Repo.reload!(harness)
        assert reloaded.machine_id == machine.id
        assert machine.status == :running

        # 2. Lifecycle transitions stamped in order:
        #    pending → provisioning → running
        transitions =
          from(t in Transition,
            where: t.machine_id == ^machine.id,
            order_by: [asc: t.id],
            select: {t.from_status, t.to_status, t.source}
          )
          |> Repo.all()

        # The transition table records every flip — including the
        # "log_event" same-status rows from log_persistent. Filter to
        # the real status changes.
        status_changes =
          transitions
          |> Enum.filter(fn {from, to, _} -> from != to end)
          |> Enum.map(fn {from, to, _} -> {from, to} end)

        assert {"pending", "provisioning"} in status_changes
        assert {"provisioning", "running"} in status_changes

        # 3. Agent credentials minted (openclaw_credentials row).
        credential = Repo.get_by(Credential, harness_id: harness.id)
        assert credential
        assert is_binary(credential.auth_token)

        # 4. Persistent timeline events written by log_persistent —
        #    the chat-detail page reads these. Pin the visible-to-user
        #    progress messages so a refactor doesn't drop them.
        reasons = Enum.map(transitions, fn {_, _, _src} = _t -> _t end)

        reason_texts =
          from(t in Transition, where: t.machine_id == ^machine.id, select: t.reason)
          |> Repo.all()

        assert "Setting up your brain…" in reason_texts
        assert "Your brain is starting up…" in reason_texts
        assert "Almost ready…" in reason_texts
        assert "Your brain is ready" in reason_texts

        _ = reasons
      end)
    end

    test "credentials are reused on a second provision (idempotent)", %{agent: agent} do
      harness = harness_fixture(org_fixture())

      GBrain.Infra.Adapters.Stub.with_agent(agent, fn ->
        {:ok, _} = Harnesses.provision(harness)
        first = Repo.get_by!(Credential, harness_id: harness.id)

        # Tear down the machine and re-provision — the credential row
        # should NOT be re-minted (its auth_token has been distributed
        # to the agent's gateway already; a fresh one would invalidate
        # in-flight JWTs).
        :ok = Harnesses.destroy_machine(harness)
        {:ok, _} = Harnesses.provision(harness)

        second = Repo.get_by!(Credential, harness_id: harness.id)
        assert first.auth_token == second.auth_token
      end)
    end
  end
end
