defmodule GBrainWeb.Workspace.HarnessSettingsLiveTest do
  use GBrainWeb.ConnCase, async: true

  import Phoenix.LiveViewTest
  import GBrain.TestHelpers

  alias GBrain.Accounts
  alias GBrain.Harnesses
  alias GBrain.Orgs.Membership
  alias GBrain.Repo

  defp session_as(conn, user) do
    Phoenix.ConnTest.init_test_session(conn, %{user_id: user.id})
  end

  defp admin_user(org), do: Accounts.get_user(org.payor_user_id)

  defp member_user!(org) do
    user = user_fixture()

    %{org_id: org.id, user_id: user.id, role: :member}
    |> Membership.changeset()
    |> Repo.insert!()

    user
  end

  describe "auth" do
    test "anonymous visit redirects home", %{conn: conn} do
      harness = harness_fixture(org_fixture())

      assert {:error, {:redirect, %{to: "/"}}} =
               live(conn, ~p"/workspace/harnesses/#{harness.id}/settings")
    end

    test "non-admin member is bounced to org dashboard with flash", %{conn: conn} do
      org = org_fixture()
      harness = harness_fixture(org)
      member = member_user!(org)

      assert {:error, {:redirect, %{to: path}}} =
               live(session_as(conn, member), ~p"/workspace/harnesses/#{harness.id}/settings")

      assert path == ~p"/workspace/orgs/#{org.id}"
    end
  end

  describe "rename" do
    setup %{conn: conn} do
      org = org_fixture()
      harness = harness_fixture(org, %{name: "First Brain"})
      conn = session_as(conn, admin_user(org))
      {:ok, conn: conn, org: org, harness: harness}
    end

    test "renders the current name pre-filled in the form", %{conn: conn, harness: harness} do
      {:ok, _lv, html} = live(conn, ~p"/workspace/harnesses/#{harness.id}/settings")
      assert html =~ ~s|value="First Brain"|
    end

    test "submitting a new name persists it and updates the page title", %{
      conn: conn,
      harness: harness
    } do
      {:ok, lv, _} = live(conn, ~p"/workspace/harnesses/#{harness.id}/settings")

      html =
        lv
        |> form("form", harness: %{name: "Second Brain"})
        |> render_submit()

      assert html =~ "Second Brain"
      assert Harnesses.get(harness.id).name == "Second Brain"
    end

    test "submitting an empty name surfaces a validation error and doesn't persist", %{
      conn: conn,
      harness: harness
    } do
      {:ok, lv, _} = live(conn, ~p"/workspace/harnesses/#{harness.id}/settings")

      html =
        lv
        |> form("form", harness: %{name: ""})
        |> render_submit()

      assert html =~ "can&#39;t be blank"
      assert Harnesses.get(harness.id).name == "First Brain"
    end
  end

  describe "danger zone" do
    test "links to the destroy confirmation route", %{conn: conn} do
      org = org_fixture()
      harness = harness_fixture(org)
      conn = session_as(conn, admin_user(org))

      {:ok, _lv, html} = live(conn, ~p"/workspace/harnesses/#{harness.id}/settings")

      assert html =~
               "/workspace/harnesses/#{harness.id}/confirmation?intent=destroy"

      assert html =~ "Delete brain"
    end
  end
end
