defmodule GBrain.Harnesses.OpenClaw.CronTest do
  use GBrain.DataCase, async: true

  import GBrain.TestHelpers

  alias GBrain.Harnesses.Harness
  alias GBrain.Machines.Machine
  alias GBrain.Harnesses.OpenClaw.Cron
  alias GBrain.Harnesses.OpenClaw.Credential
  alias GBrain.Harnesses.OpenClaw.Notes.StubClient
  alias GBrain.Repo

  defp running_harness! do
    user = user_fixture()
    org = org_fixture(creator: user)
    harness = harness_fixture(org)

    {:ok, machine} =
      %{
        adapter: :docker,
        status: :running
      }
      |> Machine.create_changeset()
      |> Repo.insert()

    {:ok, machine} =
      machine
      |> Machine.external_id_changeset("gbrain-machine-#{machine.id}")
      |> Repo.update()

    {:ok, _machine} =
      machine
      |> Machine.endpoint_url_changeset("ws://127.0.0.1:#{28_000 + machine.id}")
      |> Repo.update()

    {:ok, harness} =
      harness
      |> Harness.attach_machine_changeset(machine.id)
      |> Repo.update()

    %{harness_id: harness.id, auth_token: "shared-secret-#{harness.id}"}
    |> Credential.create_changeset()
    |> Repo.insert!()

    harness
  end

  defp put_cron_response(machine_id, body) do
    StubClient.put_cron(machine_id, body)
  end

  describe "list/1 — preconditions" do
    test "errors when the brain has no machine" do
      harness = harness_fixture(org_fixture())
      assert {:error, :no_machine} = Cron.list(harness)
    end

    test "errors when the machine has no endpoint_url" do
      harness = harness_fixture(org_fixture())

      {:ok, machine} =
        %{adapter: :docker, status: :running}
        |> Machine.create_changeset()
        |> Repo.insert()

      {:ok, harness} =
        harness
        |> Harness.attach_machine_changeset(machine.id)
        |> Repo.update()

      assert {:error, :no_endpoint_url} = Cron.list(harness)
    end

    test "errors when no openclaw credential exists" do
      harness = harness_fixture(org_fixture())

      {:ok, machine} =
        %{adapter: :docker, status: :running}
        |> Machine.create_changeset()
        |> Repo.insert()

      {:ok, machine} =
        machine
        |> Machine.endpoint_url_changeset("ws://127.0.0.1:18789")
        |> Repo.update()

      {:ok, harness} =
        harness
        |> Harness.attach_machine_changeset(machine.id)
        |> Repo.update()

      _ = machine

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

      put_cron_response(harness.machine_id, %{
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
      StubClient.put_status(harness.machine_id, :cron, 503)

      assert {:error, :service_unavailable} = Cron.list(harness)
    end

    test "401 becomes :unauthorized" do
      harness = running_harness!()
      StubClient.put_status(harness.machine_id, :cron, 401)

      assert {:error, :unauthorized} = Cron.list(harness)
    end

    test "403 becomes :forbidden" do
      harness = running_harness!()
      StubClient.put_status(harness.machine_id, :cron, 403)

      assert {:error, :forbidden} = Cron.list(harness)
    end
  end
end
