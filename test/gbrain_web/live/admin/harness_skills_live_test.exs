defmodule GBrainWeb.Admin.HarnessSkillsLiveTest do
  use GBrainWeb.ConnCase, async: false

  import Phoenix.LiveViewTest
  import GBrain.TestHelpers

  alias GBrain.Harnesses.Machine
  alias GBrain.OpenClaw.Credential
  alias GBrain.Repo

  setup do
    prior = Application.get_env(:gbrain, :admin_emails)
    Application.put_env(:gbrain, :admin_emails, ["brad@overton.xyz"])

    on_exit(fn ->
      if prior,
        do: Application.put_env(:gbrain, :admin_emails, prior),
        else: Application.delete_env(:gbrain, :admin_emails)
    end)

    :ok
  end

  defp signed_in(conn, user_id) do
    Plug.Test.init_test_session(conn, %{"user_id" => user_id})
  end

  defp running_machine!(harness, attrs \\ []) do
    attrs =
      Keyword.merge(
        [
          adapter: :docker,
          status: :running,
          external_id: "gbrain-b#{harness.id}",
          endpoint_url: "ws://127.0.0.1:18789",
          last_agent_at: DateTime.utc_now(),
          last_agent_status: :ok
        ],
        attrs
      )

    %Machine{
      harness_id: harness.id,
      adapter: attrs[:adapter],
      status: attrs[:status],
      external_id: attrs[:external_id],
      endpoint_url: attrs[:endpoint_url],
      last_agent_at: attrs[:last_agent_at],
      last_agent_status: attrs[:last_agent_status]
    }
    |> Repo.insert!()
  end

  defp insert_credential!(harness) do
    %{harness_id: harness.id, auth_token: "tok-test-#{harness.id}"}
    |> Credential.create_changeset()
    |> Repo.insert!()
  end

  # Override the openclaw client to a fake module so the LiveView can
  # exercise the success/error paths without opening a real WS.
  defp with_fake_client(module) do
    prior = Application.get_env(:gbrain, :openclaw_ws_client_module)
    Application.put_env(:gbrain, :openclaw_ws_client_module, module)
    on_exit(fn -> Application.put_env(:gbrain, :openclaw_ws_client_module, prior) end)
  end

  describe "auth" do
    test "anonymous gets 404 (admin section is invisible)", %{conn: conn} do
      org = org_fixture()
      harness = harness_fixture(org)

      conn = get(conn, ~p"/admin/harnesses/#{harness.id}/skills")
      assert conn.status == 404
    end

    test "non-admin signed-in user gets 404", %{conn: conn} do
      user = user_fixture(email: "stranger@example.com")
      org = org_fixture()
      harness = harness_fixture(org)

      conn = get(signed_in(conn, user.id), ~p"/admin/harnesses/#{harness.id}/skills")
      assert conn.status == 404
    end

    test "missing harness redirects to admin index", %{conn: conn} do
      admin = user_fixture(email: "brad@overton.xyz")

      assert {:error, {:redirect, %{to: path}}} =
               live(signed_in(conn, admin.id), ~p"/admin/harnesses/9999999/skills")

      assert path == ~p"/admin/harnesses"
    end
  end

  describe "render" do
    test "shows a friendly error when the brain has no machine", %{conn: conn} do
      admin = user_fixture(email: "brad@overton.xyz")
      org = org_fixture()
      harness = harness_fixture(org)

      {:ok, _view, html} =
        live(signed_in(conn, admin.id), ~p"/admin/harnesses/#{harness.id}/skills")

      assert html =~ "skills"
      assert html =~ "hasn&#39;t been set up"
    end

    test "shows a friendly error when machine has no endpoint_url", %{conn: conn} do
      admin = user_fixture(email: "brad@overton.xyz")
      org = org_fixture()
      harness = harness_fixture(org)
      _ = running_machine!(harness, endpoint_url: nil)

      {:ok, _view, html} =
        live(signed_in(conn, admin.id), ~p"/admin/harnesses/#{harness.id}/skills")

      assert html =~ "skills"
      assert html =~ "isn&#39;t reachable"
    end

    test "renders the skill inventory for a running brain (eligible + ineligible)", %{conn: conn} do
      admin = user_fixture(email: "brad@overton.xyz")
      org = org_fixture()
      harness = harness_fixture(org)
      _ = running_machine!(harness)
      _ = insert_credential!(harness)

      defmodule FakeClient.Inventory do
        def call(_url, _token, "skills.status", _params) do
          {:ok,
           %{
             "workspaceDir" => "/data/workspace",
             "managedSkillsDir" => "/data/skills",
             "skills" => [
               %{
                 "name" => "1password",
                 "skillKey" => "1password",
                 "emoji" => "🔐",
                 "description" => "Use the 1Password CLI to fetch secrets.",
                 "always" => false,
                 "disabled" => false,
                 "blockedByAllowlist" => false,
                 "eligible" => true,
                 "bundled" => true
               },
               %{
                 "name" => "github",
                 "skillKey" => "github",
                 "emoji" => "🐙",
                 "description" => "Talk to GitHub.",
                 "always" => false,
                 "disabled" => false,
                 "blockedByAllowlist" => false,
                 "eligible" => false,
                 "bundled" => true
               }
             ]
           }}
        end
      end

      with_fake_client(FakeClient.Inventory)

      {:ok, _view, html} =
        live(signed_in(conn, admin.id), ~p"/admin/harnesses/#{harness.id}/skills")

      assert html =~ "1password"
      assert html =~ "Use the 1Password CLI"
      assert html =~ "github"
      assert html =~ "Missing requirements"
      assert html =~ "2 total"
      assert html =~ "1 ready"
    end

    test "surfaces RPC errors in the error panel", %{conn: conn} do
      admin = user_fixture(email: "brad@overton.xyz")
      org = org_fixture()
      harness = harness_fixture(org)
      _ = running_machine!(harness)
      _ = insert_credential!(harness)

      defmodule FakeClient.RpcErr do
        def call(_url, _token, _method, _params) do
          {:error, {:rpc_error, %{"code" => "AUTH_FAILED", "message" => "bad token"}}}
        end
      end

      with_fake_client(FakeClient.RpcErr)

      {:ok, _view, html} =
        live(signed_in(conn, admin.id), ~p"/admin/harnesses/#{harness.id}/skills")

      assert html =~ "Couldn&#39;t load skills"
      assert html =~ "bad token"
    end
  end
end
