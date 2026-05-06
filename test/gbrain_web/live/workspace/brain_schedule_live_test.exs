defmodule GBrainWeb.Workspace.BrainScheduleLiveTest do
  use GBrainWeb.ConnCase, async: false

  import Phoenix.LiveViewTest
  import GBrain.TestHelpers

  alias GBrain.Brains.Machine
  alias GBrain.OpenClaw.Credential
  alias GBrain.Repo

  defp session_as(conn, user) do
    Phoenix.ConnTest.init_test_session(conn, %{user_id: user.id})
  end

  defp running_machine!(brain, attrs \\ []) do
    attrs =
      Keyword.merge(
        [
          adapter: :docker,
          status: :running,
          external_id: "gbrain-b#{brain.id}",
          endpoint_url: "ws://127.0.0.1:18789",
          last_agent_at: DateTime.utc_now(),
          last_agent_status: :ok
        ],
        attrs
      )

    %Machine{
      brain_id: brain.id,
      adapter: attrs[:adapter],
      status: attrs[:status],
      external_id: attrs[:external_id],
      endpoint_url: attrs[:endpoint_url],
      last_agent_at: attrs[:last_agent_at],
      last_agent_status: attrs[:last_agent_status]
    }
    |> Repo.insert!()
  end

  defp insert_credential!(brain) do
    %{brain_id: brain.id, auth_token: "tok-test-#{brain.id}"}
    |> Credential.create_changeset()
    |> Repo.insert!()
  end

  defp with_fake_client(module) do
    prior = Application.get_env(:gbrain, :openclaw_ws_client_module)
    Application.put_env(:gbrain, :openclaw_ws_client_module, module)
    on_exit(fn -> Application.put_env(:gbrain, :openclaw_ws_client_module, prior) end)
  end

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
      user = user_fixture()
      org = org_fixture(creator: user)
      brain = brain_fixture(org)
      _ = running_machine!(brain)
      _ = insert_credential!(brain)

      defmodule FakeClient.Empty do
        def call(_url, _token, "cron.list", _params) do
          {:ok, %{"jobs" => [], "total" => 0, "hasMore" => false}}
        end
      end

      with_fake_client(FakeClient.Empty)

      {:ok, _view, html} =
        live(session_as(conn, user), ~p"/workspace/brains/#{brain.id}/schedule")

      assert html =~ "Schedule"
      assert html =~ "No schedule yet"
    end

    test "renders scheduled triggers in plain English", %{conn: conn} do
      user = user_fixture()
      org = org_fixture(creator: user)
      brain = brain_fixture(org)
      _ = running_machine!(brain)
      _ = insert_credential!(brain)

      defmodule FakeClient.Triggers do
        def call(_url, _token, "cron.list", _params) do
          {:ok,
           %{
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
           }}
        end
      end

      with_fake_client(FakeClient.Triggers)

      {:ok, _view, html} =
        live(session_as(conn, user), ~p"/workspace/brains/#{brain.id}/schedule")

      # Names render
      assert html =~ "Weekly roundup"
      assert html =~ "Morning briefing"

      # Plain-English humanization of crons
      assert html =~ "Every Monday at 9:00 AM"
      assert html =~ "Every weekday at 8:00 AM"

      # Payload messages render
      assert html =~ "Compile this week"
      assert html =~ "summarize my inbox"

      # Descriptions render when present
      assert html =~ "Weekly catchup roundup"

      # Disabled jobs get the badge
      assert html =~ "Disabled"
    end

    test "falls back to raw cron for unrecognised expressions", %{conn: conn} do
      user = user_fixture()
      org = org_fixture(creator: user)
      brain = brain_fixture(org)
      _ = running_machine!(brain)
      _ = insert_credential!(brain)

      defmodule FakeClient.RawCron do
        def call(_url, _token, "cron.list", _params) do
          {:ok,
           %{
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
           }}
        end
      end

      with_fake_client(FakeClient.RawCron)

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

    test "surfaces RPC errors in the error panel", %{conn: conn} do
      user = user_fixture()
      org = org_fixture(creator: user)
      brain = brain_fixture(org)
      _ = running_machine!(brain)
      _ = insert_credential!(brain)

      defmodule FakeClient.RpcErr do
        def call(_url, _token, _method, _params) do
          {:error, {:rpc_error, %{"code" => "METHOD_NOT_FOUND", "message" => "no such method"}}}
        end
      end

      with_fake_client(FakeClient.RpcErr)

      {:ok, _view, html} =
        live(session_as(conn, user), ~p"/workspace/brains/#{brain.id}/schedule")

      assert html =~ "Couldn&#39;t load the schedule"
      assert html =~ "no such method"
    end
  end
end
