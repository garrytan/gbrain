defmodule GBrainWeb.Workspace.HarnessScheduleLiveTest do
  use GBrainWeb.ConnCase, async: true

  import Phoenix.LiveViewTest
  import GBrain.TestHelpers

  alias GBrain.Harnesses.Harness
  alias GBrain.Machines.Machine
  alias GBrain.Harnesses.OpenClaw.Credential
  alias GBrain.Harnesses.OpenClaw.Notes.StubClient
  alias GBrain.Repo

  defp session_as(conn, user) do
    Phoenix.ConnTest.init_test_session(conn, %{user_id: user.id})
  end

  defp running_harness!(opts \\ []) do
    user = opts[:user] || user_fixture()
    org = opts[:org] || org_fixture(creator: user)
    harness = harness_fixture(org)

    {:ok, machine} =
      %{adapter: :docker, status: :running}
      |> Machine.create_changeset()
      |> Repo.insert()

    {:ok, machine} =
      machine
      |> Machine.external_id_changeset("gbrain-machine-#{machine.id}")
      |> Repo.update()

    {:ok, machine} =
      machine
      |> Machine.endpoint_url_changeset("ws://127.0.0.1:#{28_000 + machine.id}")
      |> Repo.update()

    {:ok, harness} =
      harness
      |> Harness.attach_machine_changeset(machine.id)
      |> Repo.update()

    %{harness_id: harness.id, auth_token: "tok-test-#{harness.id}"}
    |> Credential.create_changeset()
    |> Repo.insert!()

    %{user: user, harness: harness, machine: machine}
  end

  defp put_cron_response(machine_id, body) do
    StubClient.put_cron(machine_id, body)
  end

  describe "auth + access" do
    test "anonymous visit redirects home", %{conn: conn} do
      org = org_fixture()
      harness = harness_fixture(org)

      assert {:error, {:redirect, %{to: "/"}}} =
               live(conn, ~p"/workspace/harnesses/#{harness.id}/schedule")
    end

    test "non-member is redirected", %{conn: conn} do
      other = user_fixture()
      org = org_fixture()
      harness = harness_fixture(org)

      assert {:error, {:redirect, %{to: "/workspace"}}} =
               live(session_as(conn, other), ~p"/workspace/harnesses/#{harness.id}/schedule")
    end

    test "missing harness redirects", %{conn: conn} do
      user = user_fixture()

      assert {:error, {:redirect, %{to: "/workspace"}}} =
               live(session_as(conn, user), ~p"/workspace/harnesses/9999999/schedule")
    end
  end

  describe "render" do
    test "shows the empty state when the brain has no schedules", %{conn: conn} do
      %{user: user, harness: harness, machine: machine} = running_harness!()
      put_cron_response(machine.id, %{"jobs" => [], "total" => 0, "hasMore" => false})

      {:ok, _view, html} =
        live(session_as(conn, user), ~p"/workspace/harnesses/#{harness.id}/schedule")

      assert html =~ "Schedule"
      assert html =~ "No schedule yet"
    end

    test "renders scheduled triggers in plain English", %{conn: conn} do
      %{user: user, harness: harness, machine: machine} = running_harness!()

      put_cron_response(machine.id, %{
        "jobs" => [
          %{
            "id" => "uuid-1",
            "name" => "Weekly roundup",
            "description" => "Weekly catchup roundup",
            "enabled" => true,
            "schedule" => %{"kind" => "cron", "expr" => "0 9 * * 1"},
            "payload" => %{
              "kind" => "agentTurn",
              "message" => "Compile this week's findings."
            },
            "state" => %{"nextRunAtMs" => 1_778_144_400_000}
          },
          %{
            "id" => "uuid-2",
            "name" => "Morning briefing",
            "enabled" => false,
            "schedule" => %{"kind" => "cron", "expr" => "0 8 * * 1-5"},
            "payload" => %{"kind" => "agentTurn", "message" => "summarize my inbox"}
          }
        ],
        "total" => 2,
        "hasMore" => false
      })

      {:ok, _view, html} =
        live(session_as(conn, user), ~p"/workspace/harnesses/#{harness.id}/schedule")

      assert html =~ "Weekly roundup"
      assert html =~ "Morning briefing"
      assert html =~ "Every Monday at 9:00 AM"
      assert html =~ "Every weekday at 8:00 AM"
      assert html =~ "Compile this week"
      assert html =~ "summarize my inbox"
      assert html =~ "Weekly catchup roundup"
      assert html =~ "Disabled"
    end

    test "falls back to raw cron for unrecognised expressions", %{conn: conn} do
      %{user: user, harness: harness, machine: machine} = running_harness!()

      put_cron_response(machine.id, %{
        "jobs" => [
          %{
            "id" => "uuid-weird",
            "name" => "Oddly scheduled",
            "enabled" => true,
            "schedule" => %{"kind" => "cron", "expr" => "5,20,35 7 * 1-3 *"},
            "payload" => %{"kind" => "agentTurn", "message" => "do the thing"}
          }
        ],
        "total" => 1,
        "hasMore" => false
      })

      {:ok, _view, html} =
        live(session_as(conn, user), ~p"/workspace/harnesses/#{harness.id}/schedule")

      assert html =~ "5,20,35 7 * 1-3 *"
    end

    test "shows a friendly error when the brain has no machine", %{conn: conn} do
      user = user_fixture()
      org = org_fixture(creator: user)
      harness = harness_fixture(org)

      {:ok, _view, html} =
        live(session_as(conn, user), ~p"/workspace/harnesses/#{harness.id}/schedule")

      assert html =~ "Couldn&#39;t load the schedule"
      assert html =~ "hasn&#39;t been set up"
    end

    test "surfaces a 503 from the brain's cron service as a wait-and-retry hint", %{conn: conn} do
      %{user: user, harness: harness, machine: machine} = running_harness!()
      StubClient.put_status(machine.id, :cron, 503)

      {:ok, _view, html} =
        live(session_as(conn, user), ~p"/workspace/harnesses/#{harness.id}/schedule")

      assert html =~ "Couldn&#39;t load the schedule"
    end
  end
end
