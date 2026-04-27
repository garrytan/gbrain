defmodule GBrainWeb.Workspace.BrainSkillsLiveTest do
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
          endpoint_url: "ws://127.0.0.1:18789"
        ],
        attrs
      )

    %Machine{
      brain_id: brain.id,
      adapter: attrs[:adapter],
      status: attrs[:status],
      external_id: attrs[:external_id],
      endpoint_url: attrs[:endpoint_url]
    }
    |> Repo.insert!()
  end

  defp insert_credential!(brain) do
    %{brain_id: brain.id, auth_token: "tok-test-#{brain.id}"}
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

  describe "auth + access" do
    test "anonymous visit redirects home", %{conn: conn} do
      org = org_fixture()
      brain = brain_fixture(org)

      assert {:error, {:redirect, %{to: "/"}}} =
               live(conn, ~p"/workspace/brains/#{brain.id}/skills")
    end

    test "non-member is redirected", %{conn: conn} do
      other = user_fixture()
      org = org_fixture()
      brain = brain_fixture(org)

      assert {:error, {:redirect, %{to: "/workspace"}}} =
               live(session_as(conn, other), ~p"/workspace/brains/#{brain.id}/skills")
    end

    test "missing brain redirects", %{conn: conn} do
      user = user_fixture()

      assert {:error, {:redirect, %{to: "/workspace"}}} =
               live(session_as(conn, user), ~p"/workspace/brains/9999999/skills")
    end
  end

  describe "render" do
    test "shows a friendly error when the brain has no machine", %{conn: conn} do
      user = user_fixture()
      org = org_fixture(creator: user)
      brain = brain_fixture(org)

      {:ok, _view, html} = live(session_as(conn, user), ~p"/workspace/brains/#{brain.id}/skills")

      assert html =~ "Skills"
      assert html =~ "hasn&#39;t been provisioned"
    end

    test "shows a friendly error when machine has no endpoint_url", %{conn: conn} do
      user = user_fixture()
      org = org_fixture(creator: user)
      brain = brain_fixture(org)
      _ = running_machine!(brain, endpoint_url: nil)

      {:ok, _view, html} = live(session_as(conn, user), ~p"/workspace/brains/#{brain.id}/skills")

      assert html =~ "Skills"
      assert html =~ "endpoint"
    end

    test "renders the skill inventory for a running brain (eligible + ineligible)", %{conn: conn} do
      user = user_fixture()
      org = org_fixture(creator: user)
      brain = brain_fixture(org)
      _ = running_machine!(brain)
      _ = insert_credential!(brain)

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

      {:ok, _view, html} = live(session_as(conn, user), ~p"/workspace/brains/#{brain.id}/skills")

      # Eligible skill is shown.
      assert html =~ "1password"
      assert html =~ "Use the 1Password CLI"
      # Ineligible skill is hidden — workstation-only skills pollute
      # the page since brains run in a Linux container.
      refute html =~ "github"
      refute html =~ "Talk to GitHub"
      # Active count + a footer note about what's been hidden.
      assert html =~ "1 active"
      assert html =~ "1 workstation-only skills hidden"
    end

    test "surfaces RPC errors in the error panel", %{conn: conn} do
      user = user_fixture()
      org = org_fixture(creator: user)
      brain = brain_fixture(org)
      _ = running_machine!(brain)
      _ = insert_credential!(brain)

      defmodule FakeClient.RpcErr do
        def call(_url, _token, _method, _params) do
          {:error, {:rpc_error, %{"code" => "AUTH_FAILED", "message" => "bad token"}}}
        end
      end

      with_fake_client(FakeClient.RpcErr)

      {:ok, _view, html} = live(session_as(conn, user), ~p"/workspace/brains/#{brain.id}/skills")

      assert html =~ "Couldn&#39;t load skills"
      assert html =~ "bad token"
    end
  end
end
