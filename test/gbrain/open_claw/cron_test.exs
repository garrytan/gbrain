defmodule GBrain.OpenClaw.CronTest do
  # Not async — shares the StubClient ETS table.
  use GBrain.DataCase, async: false

  import GBrain.TestHelpers

  alias GBrain.Brains.Machine
  alias GBrain.OpenClaw.Cron
  alias GBrain.OpenClaw.Credential
  alias GBrain.OpenClaw.Notes.StubClient
  alias GBrain.Repo

  defp running_brain! do
    user = user_fixture()
    org = org_fixture(creator: user)
    brain = brain_fixture(org)

    # Encode brain id in the gateway port so the StubClient (which
    # decodes brain id from URL port) routes responses correctly.
    # Gateway and notes endpoints can both ride the same scheme in
    # tests because no real socket binds.
    %Machine{
      brain_id: brain.id,
      adapter: :docker,
      status: :running,
      external_id: "gbrain-b#{brain.id}",
      endpoint_url: "ws://127.0.0.1:#{28_000 + brain.id}",
      last_agent_at: DateTime.utc_now(),
      last_agent_status: :ok
    }
    |> Repo.insert!()

    %{brain_id: brain.id, auth_token: "shared-secret-#{brain.id}"}
    |> Credential.create_changeset()
    |> Repo.insert!()

    brain
  end

  defp put_cron_response(brain_id, body) do
    # Reach into the StubClient's ETS table so the per-route key
    # shape stays an implementation detail of the stub.
    table = GBrain.OpenClaw.Notes.StubClient

    if :ets.whereis(table) == :undefined do
      :ets.new(table, [:public, :named_table, :set, read_concurrency: true])
    end

    :ets.insert(table, {{:cron, brain_id}, body})
    :ok
  end

  # No StubClient.reset() — async tests across modules would race
  # on the shared ETS table. Each test uses a unique brain.id, so
  # keys never collide.

  describe "list/1 — preconditions" do
    test "errors when the brain has no machine" do
      brain = brain_fixture(org_fixture())
      assert {:error, :no_machine} = Cron.list(brain)
    end

    test "errors when the machine has no endpoint_url" do
      brain = brain_fixture(org_fixture())

      %Machine{
        brain_id: brain.id,
        adapter: :docker,
        status: :running,
        endpoint_url: nil
      }
      |> Repo.insert!()

      assert {:error, :no_endpoint_url} = Cron.list(brain)
    end

    test "errors when no openclaw credential exists" do
      brain = brain_fixture(org_fixture())

      %Machine{
        brain_id: brain.id,
        adapter: :docker,
        status: :running,
        endpoint_url: "ws://127.0.0.1:18789"
      }
      |> Repo.insert!()

      # Skip credential insert — JWT mint must fail.
      assert {:error, :no_credentials} = Cron.list(brain)
    end
  end

  describe "list/1 — happy path" do
    test "returns the envelope unchanged so the LiveView's pattern match still works" do
      brain = running_brain!()

      jobs = [
        %{"id" => "uuid-1", "name" => "Weekly", "enabled" => true},
        %{"id" => "uuid-2", "name" => "Disabled one", "enabled" => false}
      ]

      put_cron_response(brain.id, %{
        "jobs" => jobs,
        "total" => 2,
        "hasMore" => false
      })

      assert {:ok, body} = Cron.list(brain)
      assert body["jobs"] == jobs
      assert body["total"] == 2
      assert body["hasMore"] == false
    end
  end

  describe "list/1 — error mapping" do
    test "503 from the brain becomes :service_unavailable" do
      brain = running_brain!()
      StubClient.put_status(brain.id, :cron, 503)

      assert {:error, :service_unavailable} = Cron.list(brain)
    end

    test "401 becomes :unauthorized" do
      brain = running_brain!()
      StubClient.put_status(brain.id, :cron, 401)

      assert {:error, :unauthorized} = Cron.list(brain)
    end

    test "403 becomes :forbidden" do
      brain = running_brain!()
      StubClient.put_status(brain.id, :cron, 403)

      assert {:error, :forbidden} = Cron.list(brain)
    end
  end
end
