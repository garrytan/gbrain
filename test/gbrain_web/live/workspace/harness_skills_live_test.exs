defmodule GBrainWeb.Workspace.HarnessSkillsLiveTest do
  @moduledoc """
  Coverage for the workspace skills LiveView. Pins the auth gate, the
  empty/happy renders, and — critically — each `error_message/3` clause
  in the LV (no machine, no endpoint, no credentials, RPC errors with
  named reasons, gateway service-unavailable, warming-up fallback).

  The error-message helper is private; we exercise it by setting up the
  data state that drives `Harnesses.list_skills/1` to the corresponding
  `{:error, reason}` and asserting on the rendered copy.

  No mocks on internal context modules. The WS client is the external
  boundary — swapped via the `:openclaw_ws_client_module` app env,
  same pattern as the ministry test.
  """

  use GBrainWeb.ConnCase, async: false

  import Phoenix.LiveViewTest
  import Ecto.Query, only: [from: 2]
  import GBrain.TestHelpers

  alias GBrain.Harnesses.Harness
  alias GBrain.Harnesses.OpenClaw.Credential
  alias GBrain.Machines.Machine
  alias GBrain.Machines.Health
  alias GBrain.Repo

  defp session_as(conn, user) do
    Phoenix.ConnTest.init_test_session(conn, %{user_id: user.id})
  end

  defp running_machine!(harness, attrs \\ []) do
    {:ok, machine} =
      %{
        adapter: Keyword.get(attrs, :adapter, :docker),
        status: Keyword.get(attrs, :status, :running)
      }
      |> Machine.create_changeset()
      |> Repo.insert()

    {:ok, machine} =
      machine
      |> Machine.external_id_changeset(
        Keyword.get(attrs, :external_id, "gbrain-machine-#{machine.id}")
      )
      |> Repo.update()

    machine =
      case Keyword.get(attrs, :endpoint_url, "ws://127.0.0.1:18789") do
        nil ->
          machine

        url ->
          {:ok, m} = machine |> Machine.endpoint_url_changeset(url) |> Repo.update()
          m
      end

    {:ok, _harness} =
      harness
      |> Harness.attach_machine_changeset(machine.id)
      |> Repo.update()

    machine
  end

  defp insert_credential!(harness) do
    %{harness_id: harness.id, auth_token: "tok-test-#{harness.id}"}
    |> Credential.create_changeset()
    |> Repo.insert!()
  end

  defp mark_healthy!(machine) do
    %{machine_id: machine.id, status: :healthy, layer: :both}
    |> Health.upsert_changeset()
    |> Repo.insert!()
  end

  # Swap the openclaw WS client to a fake so the LV can exercise the
  # success/error paths without opening a real WS. Restored on test exit.
  defp with_fake_client(module) do
    prior = Application.get_env(:gbrain, :openclaw_ws_client_module)
    Application.put_env(:gbrain, :openclaw_ws_client_module, module)
    on_exit(fn -> Application.put_env(:gbrain, :openclaw_ws_client_module, prior) end)
  end

  defp setup_authorized(conn) do
    user = user_fixture()
    org = org_fixture(creator: user)
    harness = harness_fixture(org)
    %{user: user, org: org, harness: harness, conn: session_as(conn, user)}
  end

  describe "auth + access" do
    test "anonymous visit redirects home", %{conn: conn} do
      org = org_fixture()
      harness = harness_fixture(org)

      assert {:error, {:redirect, %{to: "/"}}} =
               live(conn, ~p"/workspace/harnesses/#{harness.id}/skills")
    end

    test "non-member is redirected", %{conn: conn} do
      other = user_fixture()
      org = org_fixture()
      harness = harness_fixture(org)

      assert {:error, {:redirect, %{to: "/workspace"}}} =
               live(session_as(conn, other), ~p"/workspace/harnesses/#{harness.id}/skills")
    end

    test "missing harness redirects", %{conn: conn} do
      user = user_fixture()

      assert {:error, {:redirect, %{to: "/workspace"}}} =
               live(session_as(conn, user), ~p"/workspace/harnesses/9999999/skills")
    end
  end

  describe "error panel — each reason maps to its human copy" do
    test "no_machine → 'hasn't been set up yet'", %{conn: conn} do
      %{conn: conn, harness: harness} = setup_authorized(conn)

      {:ok, _view, html} = live(conn, ~p"/workspace/harnesses/#{harness.id}/skills")

      assert html =~ "Couldn&#39;t load skills"
      assert html =~ "hasn&#39;t been set up"
    end

    test "no_endpoint_url with non-running status → 'wait for setup to finish'",
         %{conn: conn} do
      %{conn: conn, harness: harness} = setup_authorized(conn)
      # Machine is provisioning (not :running) and has no endpoint url —
      # the harness's derived status is :provisioning, not :running, so
      # the LV picks the "wait for setup to finish" clause.
      _machine = running_machine!(harness, endpoint_url: nil, status: :provisioning)

      {:ok, _view, html} = live(conn, ~p"/workspace/harnesses/#{harness.id}/skills")

      assert html =~ "Couldn&#39;t load skills"
      assert html =~ "wait for setup to finish"
    end

    test "no_endpoint_url with running status → 'isn't reachable. Try reprovisioning'",
         %{conn: conn} do
      %{conn: conn, harness: harness} = setup_authorized(conn)
      # Machine is running + healthy → derive_status = :running. But the
      # endpoint_url is nil, so list_skills/1 fails with :no_endpoint_url.
      # The LV's error_message picks the "reprovision to repair it" clause.
      machine = running_machine!(harness, endpoint_url: nil, status: :running)
      mark_healthy!(machine)

      {:ok, _view, html} = live(conn, ~p"/workspace/harnesses/#{harness.id}/skills")

      assert html =~ "Couldn&#39;t load skills"
      assert html =~ "isn&#39;t reachable"
      assert html =~ "reprovisioning"
    end

    test "no_credentials → 'hasn't been paired yet. Reprovision to fix it'",
         %{conn: conn} do
      %{conn: conn, harness: harness} = setup_authorized(conn)
      _machine = running_machine!(harness)
      # No Credential row inserted — auth_token/1 returns {:error, :no_credentials}.

      {:ok, _view, html} = live(conn, ~p"/workspace/harnesses/#{harness.id}/skills")

      assert html =~ "Couldn&#39;t load skills"
      assert html =~ "hasn&#39;t been paired"
      assert html =~ "Reprovision"
    end

    test "rpc_error with 'pairing required' message → friendly pairing copy",
         %{conn: conn} do
      %{conn: conn, harness: harness} = setup_authorized(conn)
      _ = running_machine!(harness)
      _ = insert_credential!(harness)

      defmodule FakePairingRequired do
        def call(_url, _token, _method, _params) do
          {:error, {:rpc_error, %{"message" => "pairing required"}}}
        end
      end

      with_fake_client(FakePairingRequired)

      {:ok, _view, html} = live(conn, ~p"/workspace/harnesses/#{harness.id}/skills")

      assert html =~ "Couldn&#39;t load skills"
      assert html =~ "hasn&#39;t finished pairing"
    end

    test "rpc_error with a custom message echoes the message verbatim",
         %{conn: conn} do
      %{conn: conn, harness: harness} = setup_authorized(conn)
      _ = running_machine!(harness)
      _ = insert_credential!(harness)

      defmodule FakeRpcCustom do
        def call(_url, _token, _method, _params) do
          {:error, {:rpc_error, %{"code" => "AUTH_FAILED", "message" => "bad token"}}}
        end
      end

      with_fake_client(FakeRpcCustom)

      {:ok, _view, html} = live(conn, ~p"/workspace/harnesses/#{harness.id}/skills")

      assert html =~ "Couldn&#39;t load skills"
      assert html =~ "bad token"
    end

    test "rpc_error without a message falls back to 'couldn't reach' generic copy",
         %{conn: conn} do
      %{conn: conn, harness: harness} = setup_authorized(conn)
      machine = running_machine!(harness)
      # Backdate the machine so warming_up?/1 returns false and the LV
      # picks the generic 'couldn't reach' clause instead of 'warming up'.
      old_ts = DateTime.add(DateTime.utc_now(), -10 * 60, :second)

      Repo.update_all(
        from(m in Machine, where: m.id == ^machine.id),
        set: [inserted_at: old_ts]
      )

      _ = insert_credential!(harness)

      defmodule FakeRpcNoMessage do
        def call(_url, _token, _method, _params) do
          {:error, {:rpc_error, %{"code" => "INTERNAL"}}}
        end
      end

      with_fake_client(FakeRpcNoMessage)

      {:ok, _view, html} = live(conn, ~p"/workspace/harnesses/#{harness.id}/skills")

      assert html =~ "Couldn&#39;t load skills"
      assert html =~ "Couldn&#39;t reach this brain"
    end

    test "rpc_error with no message and a freshly-booted machine softens to 'warming up'",
         %{conn: conn} do
      %{conn: conn, harness: harness} = setup_authorized(conn)
      _ = running_machine!(harness)
      _ = insert_credential!(harness)

      defmodule FakeRpcWarming do
        def call(_url, _token, _method, _params) do
          {:error, {:rpc_error, %{"code" => "BOOTING"}}}
        end
      end

      with_fake_client(FakeRpcWarming)

      {:ok, _view, html} = live(conn, ~p"/workspace/harnesses/#{harness.id}/skills")

      assert html =~ "Couldn&#39;t load skills"
      assert html =~ "still warming up"
    end

    test "unknown reason flows through LoadError.report and renders the warming-up fallback",
         %{conn: conn} do
      %{conn: conn, harness: harness} = setup_authorized(conn)
      _ = running_machine!(harness)
      _ = insert_credential!(harness)

      defmodule FakeUnknown do
        def call(_url, _token, _method, _params) do
          {:error, :something_else}
        end
      end

      with_fake_client(FakeUnknown)

      {:ok, _view, html} = live(conn, ~p"/workspace/harnesses/#{harness.id}/skills")

      assert html =~ "Couldn&#39;t load skills"
      # A freshly-booted machine softens the catch-all to the "warming up"
      # copy that LoadError.report renders.
      assert html =~ "still warming up"
    end
  end

  describe "render — happy path + empty + display helpers" do
    test "shows the empty state when the brain has no skills", %{conn: conn} do
      %{conn: conn, harness: harness} = setup_authorized(conn)
      _ = running_machine!(harness)
      _ = insert_credential!(harness)

      defmodule FakeEmpty do
        def call(_url, _token, _method, _params), do: {:ok, %{"skills" => []}}
      end

      with_fake_client(FakeEmpty)

      {:ok, _view, html} = live(conn, ~p"/workspace/harnesses/#{harness.id}/skills")

      assert html =~ "Skills"
      assert html =~ "No skills yet"
    end

    test "non-list payload falls through to the empty state without erroring", %{conn: conn} do
      %{conn: conn, harness: harness} = setup_authorized(conn)
      _ = running_machine!(harness)
      _ = insert_credential!(harness)

      defmodule FakeWeirdShape do
        def call(_url, _token, _method, _params), do: {:ok, %{"unexpected" => "shape"}}
      end

      with_fake_client(FakeWeirdShape)

      {:ok, _view, html} = live(conn, ~p"/workspace/harnesses/#{harness.id}/skills")

      assert html =~ "Skills"
      assert html =~ "No skills yet"
    end

    test "renders skill rows with name/description and the always-on + needs-setup badges",
         %{conn: conn} do
      %{conn: conn, harness: harness} = setup_authorized(conn)
      _ = running_machine!(harness)
      _ = insert_credential!(harness)

      defmodule FakeMix do
        def call(_url, _token, "skills.status", _params) do
          {:ok,
           %{
             "skills" => [
               %{
                 "name" => "1password",
                 "skillKey" => "1password",
                 "emoji" => "🔐",
                 "description" => "Use the 1Password CLI to fetch secrets.",
                 "always" => true,
                 "disabled" => false,
                 "blockedByAllowlist" => false,
                 "eligible" => true
               },
               %{
                 "name" => "github",
                 "skillKey" => "github",
                 "description" => "Talk to GitHub.",
                 "always" => false,
                 "disabled" => false,
                 "blockedByAllowlist" => false,
                 "eligible" => false
               },
               %{
                 "name" => "blocked-thing",
                 "skillKey" => "blocked-thing",
                 "description" => "An allowlisted-out skill.",
                 "always" => false,
                 "disabled" => false,
                 "blockedByAllowlist" => true,
                 "eligible" => true
               },
               %{
                 "name" => "off-skill",
                 "skillKey" => "off-skill",
                 "description" => "Turned off.",
                 "always" => false,
                 "disabled" => true,
                 "blockedByAllowlist" => false,
                 "eligible" => true
               }
             ]
           }}
        end
      end

      with_fake_client(FakeMix)

      {:ok, _view, html} = live(conn, ~p"/workspace/harnesses/#{harness.id}/skills")

      # name_label + description_label
      assert html =~ "1password"
      assert html =~ "Use the 1Password CLI"
      assert html =~ "github"
      assert html =~ "Talk to GitHub."

      # skill_badges — one assertion per branch
      assert html =~ "Always on"
      assert html =~ "Needs setup"
      assert html =~ "Blocked"
      assert html =~ "Disabled"
    end

    test "name_label falls back to skillKey when 'name' is absent or empty", %{conn: conn} do
      %{conn: conn, harness: harness} = setup_authorized(conn)
      _ = running_machine!(harness)
      _ = insert_credential!(harness)

      defmodule FakeFallback do
        def call(_url, _token, _method, _params) do
          {:ok,
           %{
             "skills" => [
               %{"skillKey" => "fallback-by-key", "description" => "Has skillKey only."},
               %{"name" => "", "skillKey" => "empty-name-uses-key"}
             ]
           }}
        end
      end

      with_fake_client(FakeFallback)

      {:ok, _view, html} = live(conn, ~p"/workspace/harnesses/#{harness.id}/skills")

      assert html =~ "fallback-by-key"
      assert html =~ "empty-name-uses-key"
    end

    test "name_label renders '(unnamed)' when both name and skillKey are missing",
         %{conn: conn} do
      %{conn: conn, harness: harness} = setup_authorized(conn)
      _ = running_machine!(harness)
      _ = insert_credential!(harness)

      defmodule FakeNoNames do
        def call(_url, _token, _method, _params) do
          {:ok, %{"skills" => [%{"description" => "no name, no key"}]}}
        end
      end

      with_fake_client(FakeNoNames)

      {:ok, _view, html} = live(conn, ~p"/workspace/harnesses/#{harness.id}/skills")

      assert html =~ "(unnamed)"
    end
  end

  describe "refresh" do
    test "the refresh button re-runs load_skills and re-renders the panel", %{conn: conn} do
      %{conn: conn, harness: harness} = setup_authorized(conn)
      _ = running_machine!(harness)
      _ = insert_credential!(harness)

      defmodule FakeRefresh do
        def call(_url, _token, _method, _params) do
          {:ok, %{"skills" => [%{"name" => "stable-skill", "description" => "After refresh."}]}}
        end
      end

      with_fake_client(FakeRefresh)

      {:ok, view, html} = live(conn, ~p"/workspace/harnesses/#{harness.id}/skills")
      assert html =~ "stable-skill"

      html2 = view |> element("button", "Refresh") |> render_click()
      assert html2 =~ "stable-skill"
    end
  end
end
