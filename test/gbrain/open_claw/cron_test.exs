defmodule GBrain.OpenClaw.CronTest do
  use GBrain.DataCase, async: true

  import GBrain.TestHelpers

  alias GBrain.Harnesses.Machine
  alias GBrain.OpenClaw.Cron
  alias GBrain.OpenClaw.Credential
  alias GBrain.OpenClaw.Notes.StubClient
  alias GBrain.Repo

  defp running_harness! do
    user = user_fixture()
    org = org_fixture(creator: user)
    harness = harness_fixture(org)

    # Encode brain id in the gateway port so the StubClient (which
    # decodes brain id from URL port) routes responses correctly.
    # Gateway and notes endpoints can both ride the same scheme in
    # tests because no real socket binds.
    %Machine{
      harness_id: harness.id,
      adapter: :docker,
      status: :running,
      external_id: "gbrain-b#{harness.id}",
      endpoint_url: "ws://127.0.0.1:#{28_000 + harness.id}",
      last_agent_at: DateTime.utc_now(),
      last_agent_status: :ok
    }
    |> Repo.insert!()

    %{harness_id: harness.id, auth_token: "shared-secret-#{harness.id}"}
    |> Credential.create_changeset()
    |> Repo.insert!()

    harness
  end

  defp put_cron_response(harness_id, body) do
    StubClient.put_cron(harness_id, body)
  end

  describe "list/1 — preconditions" do
    test "errors when the brain has no machine" do
      harness = harness_fixture(org_fixture())
      assert {:error, :no_machine} = Cron.list(harness)
    end

    test "errors when the machine has no endpoint_url" do
      harness = harness_fixture(org_fixture())

      %Machine{
        harness_id: harness.id,
        adapter: :docker,
        status: :running,
        endpoint_url: nil
      }
      |> Repo.insert!()

      assert {:error, :no_endpoint_url} = Cron.list(harness)
    end

    test "errors when no openclaw credential exists" do
      harness = harness_fixture(org_fixture())

      %Machine{
        harness_id: harness.id,
        adapter: :docker,
        status: :running,
        endpoint_url: "ws://127.0.0.1:18789"
      }
      |> Repo.insert!()

      # Skip credential insert — JWT mint must fail.
      assert {:error, :no_credentials} = Cron.list(harness)
    end
  end

  describe "list/1 — happy path" do
    test "returns the envelope unchanged so the LiveView's pattern match still works" do
      harness = running_harness!()

      jobs = [
        %{"id" => "uuid-1", "name" => "Weekly", "enabled" => true},
        %{"id" => "uuid-2", "name" => "Disabled one", "enabled" => false}
      ]

      put_cron_response(harness.id, %{
        "jobs" => jobs,
        "total" => 2,
        "hasMore" => false
      })

      assert {:ok, body} = Cron.list(harness)
      assert body["jobs"] == jobs
      assert body["total"] == 2
      assert body["hasMore"] == false
    end
  end

  describe "list/1 — error mapping" do
    test "503 from the brain becomes :service_unavailable" do
      harness = running_harness!()
      StubClient.put_status(harness.id, :cron, 503)

      assert {:error, :service_unavailable} = Cron.list(harness)
    end

    test "401 becomes :unauthorized" do
      harness = running_harness!()
      StubClient.put_status(harness.id, :cron, 401)

      assert {:error, :unauthorized} = Cron.list(harness)
    end

    test "403 becomes :forbidden" do
      harness = running_harness!()
      StubClient.put_status(harness.id, :cron, 403)

      assert {:error, :forbidden} = Cron.list(harness)
    end
  end
end
