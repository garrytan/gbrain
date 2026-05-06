defmodule GBrainWeb.Workspace.BrainScheduleLiveTest do
  # Not async — see brain_notes_live_test.exs for the same caveat.
  use GBrainWeb.ConnCase, async: false

  import Phoenix.LiveViewTest
  import GBrain.TestHelpers

  alias GBrain.Brains.Machine
  alias GBrain.OpenClaw.Credential
  alias GBrain.OpenClaw.Notes.StubClient
  alias GBrain.Repo

  defp session_as(conn, user) do
    Phoenix.ConnTest.init_test_session(conn, %{user_id: user.id})
  end

  defp running_brain!(opts \\ []) do
    user = opts[:user] || user_fixture()
    org = opts[:org] || org_fixture(creator: user)
    brain = brain_fixture(org)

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

    %{brain_id: brain.id, auth_token: "tok-test-#{brain.id}"}
    |> Credential.create_changeset()
    |> Repo.insert!()

    %{user: user, brain: brain}
  end

  defp put_cron_response(brain_id, body) do
    table = GBrain.OpenClaw.Notes.StubClient

    if :ets.whereis(table) == :undefined do
      :ets.new(table, [:public, :named_table, :set, read_concurrency: true])
    end

    :ets.insert(table, {{:cron, brain_id}, body})
    :ok
  end

  # No StubClient.reset() in setup — concurrent tests across modules
  # would race on the shared ETS table. Each test uses a unique
  # brain.id (factory sequence) so keys never collide.

  describe "auth + access" do
    test "anonymous visit redirects home", %{conn: conn} do
      org = org_fixture()
      brain = brain_fixture(org)

      assert {:error, {:redirect, %{to: "/"}}} =
               live(conn, ~p"/workspace/brains/#{brain.id}/schedule")
    end

    test "non-member is redirected", %{conn: conn} do
      other = user_fixture()
      org = org_fixture()
      brain = brain_fixture(org)

      assert {:error, {:redirect, %{to: "/workspace"}}} =
               live(session_as(conn, other), ~p"/workspace/brains/#{brain.id}/schedule")
    end

    test "missing brain redirects", %{conn: conn} do
      user = user_fixture()

      assert {:error, {:redirect, %{to: "/workspace"}}} =
               live(session_as(conn, user), ~p"/workspace/brains/9999999/schedule")
    end
  end

  describe "render" do
    test "shows the empty state when the brain has no schedules", %{conn: conn} do
      %{user: user, brain: brain} = running_brain!()
      put_cron_response(brain.id, %{"jobs" => [], "total" => 0, "hasMore" => false})

      {:ok, _view, html} =
        live(session_as(conn, user), ~p"/workspace/brains/#{brain.id}/schedule")

      assert html =~ "Schedule"
      assert html =~ "No schedule yet"
    end

    test "renders scheduled triggers in plain English", %{conn: conn} do
      %{user: user, brain: brain} = running_brain!()

      put_cron_response(brain.id, %{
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
        live(session_as(conn, user), ~p"/workspace/brains/#{brain.id}/schedule")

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
      %{user: user, brain: brain} = running_brain!()

      put_cron_response(brain.id, %{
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
        live(session_as(conn, user), ~p"/workspace/brains/#{brain.id}/schedule")

      assert html =~ "5,20,35 7 * 1-3 *"
    end

    test "shows a friendly error when the brain has no machine", %{conn: conn} do
      user = user_fixture()
      org = org_fixture(creator: user)
      brain = brain_fixture(org)

      {:ok, _view, html} =
        live(session_as(conn, user), ~p"/workspace/brains/#{brain.id}/schedule")

      assert html =~ "Couldn&#39;t load the schedule"
      assert html =~ "hasn&#39;t been set up"
    end

    test "surfaces a 503 from the brain's cron service as a wait-and-retry hint", %{conn: conn} do
      %{user: user, brain: brain} = running_brain!()
      StubClient.put_status(brain.id, :cron, 503)

      {:ok, _view, html} =
        live(session_as(conn, user), ~p"/workspace/brains/#{brain.id}/schedule")

      assert html =~ "Couldn&#39;t load the schedule"
    end
  end
end
