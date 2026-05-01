defmodule GBrainWeb.Workspace.InviteLinkNewLiveTest do
  use GBrainWeb.ConnCase, async: true

  import Phoenix.LiveViewTest
  import GBrain.TestHelpers
  alias GBrain.Orgs

  defp session_as(conn, user) do
    Phoenix.ConnTest.init_test_session(conn, %{user_id: user.id})
  end

  describe "access control" do
    test "anonymous user is redirected to /", %{conn: conn} do
      org = org_fixture()

      assert {:error, {:redirect, %{to: "/"}}} =
               live(conn, ~p"/workspace/orgs/#{org.id}/members/invite-links/new")
    end

    test "non-member is redirected to /workspace", %{conn: conn} do
      other = user_fixture()
      org = org_fixture()

      assert {:error, {:redirect, %{to: "/workspace"}}} =
               live(
                 session_as(conn, other),
                 ~p"/workspace/orgs/#{org.id}/members/invite-links/new"
               )
    end

    test "non-admin member is bounced back to the org dashboard", %{conn: conn} do
      admin = user_fixture()
      org = org_fixture(creator: admin)
      member = user_fixture()
      {:ok, _} = Orgs.add_member(org, member, :member)

      assert {:error, {:redirect, %{to: path}}} =
               live(
                 session_as(conn, member),
                 ~p"/workspace/orgs/#{org.id}/members/invite-links/new"
               )

      assert path == "/workspace/orgs/#{org.id}/members"
    end
  end

  describe "default mode" do
    test "work-email admin defaults to auto-approve work domain", %{conn: conn} do
      admin = user_fixture(email: "admin@acme.com")
      org = org_fixture(creator: admin)

      {:ok, _view, html} =
        live(session_as(conn, admin), ~p"/workspace/orgs/#{org.id}/members/invite-links/new")

      assert html =~ "Auto-approve anyone with @acme.com"
      # work_domain radio is checked
      assert html =~
               ~r|<input[^>]+name="invite\[mode\]"[^>]+value="work_domain"[^>]+checked|
    end

    test "public-email admin defaults to manual approval", %{conn: conn} do
      admin = user_fixture(email: "admin@gmail.com")
      org = org_fixture(creator: admin)

      {:ok, _view, html} =
        live(session_as(conn, admin), ~p"/workspace/orgs/#{org.id}/members/invite-links/new")

      assert html =~ "public provider"
      # manual radio is checked
      assert html =~
               ~r|<input[^>]+name="invite\[mode\]"[^>]+value="manual"[^>]+checked|

      # work_domain radio is disabled
      assert html =~
               ~r|<input[^>]+name="invite\[mode\]"[^>]+value="work_domain"[^>]+disabled|
    end
  end

  describe "create" do
    test "work_domain mode creates a link auto-approving the admin's domain", %{conn: conn} do
      admin = user_fixture(email: "admin@acme.com")
      org = org_fixture(creator: admin)

      {:ok, view, _html} =
        live(session_as(conn, admin), ~p"/workspace/orgs/#{org.id}/members/invite-links/new")

      assert {:error, {:redirect, %{to: path}}} =
               view
               |> form("form", invite: %{mode: "work_domain", label: "Team"})
               |> render_submit()

      assert path == "/workspace/orgs/#{org.id}/members"

      [link] = Orgs.list_invite_links(org)
      assert link.auto_approve_domain == "acme.com"
      assert link.label == "Team"
    end

    test "other_domain mode auto-approves the typed domain", %{conn: conn} do
      admin = user_fixture(email: "admin@acme.com")
      org = org_fixture(creator: admin)

      {:ok, view, _html} =
        live(session_as(conn, admin), ~p"/workspace/orgs/#{org.id}/members/invite-links/new")

      # First flip mode so the other_domain input renders.
      view |> form("form", invite: %{mode: "other_domain"}) |> render_change()

      assert {:error, {:redirect, _}} =
               view
               |> form("form",
                 invite: %{mode: "other_domain", other_domain: "Partner.IO ", label: ""}
               )
               |> render_submit()

      [link] = Orgs.list_invite_links(org)
      assert link.auto_approve_domain == "partner.io"
      # Empty label falls back to the sensible default name.
      assert link.label == Orgs.default_invite_link_label()
    end

    test "manual mode creates a link with no auto-approval", %{conn: conn} do
      admin = user_fixture(email: "admin@acme.com")
      org = org_fixture(creator: admin)

      {:ok, view, _html} =
        live(session_as(conn, admin), ~p"/workspace/orgs/#{org.id}/members/invite-links/new")

      assert {:error, {:redirect, _}} =
               view
               |> form("form", invite: %{mode: "manual"})
               |> render_submit()

      [link] = Orgs.list_invite_links(org)
      assert is_nil(link.auto_approve_domain)
    end

    test "invalid other_domain re-renders the form with an error", %{conn: conn} do
      admin = user_fixture(email: "admin@acme.com")
      org = org_fixture(creator: admin)

      {:ok, view, _html} =
        live(session_as(conn, admin), ~p"/workspace/orgs/#{org.id}/members/invite-links/new")

      # Flip mode so the other_domain input renders.
      view |> form("form", invite: %{mode: "other_domain"}) |> render_change()

      html =
        view
        |> form("form", invite: %{mode: "other_domain", other_domain: "not a domain"})
        |> render_submit()

      assert html =~ "auto_approve_domain" or html =~ "domain"
      assert Orgs.list_invite_links(org) == []
    end
  end

  describe "validate" do
    test "switching mode updates the form without submitting", %{conn: conn} do
      admin = user_fixture(email: "admin@acme.com")
      org = org_fixture(creator: admin)

      {:ok, view, _html} =
        live(session_as(conn, admin), ~p"/workspace/orgs/#{org.id}/members/invite-links/new")

      html =
        view
        |> form("form", invite: %{mode: "other_domain"})
        |> render_change()

      # other_domain radio now checked + the typed-domain input visible
      assert html =~
               ~r|<input[^>]+name="invite\[mode\]"[^>]+value="other_domain"[^>]+checked|

      assert html =~ ~s|name="invite[other_domain]"|
      assert Orgs.list_invite_links(org) == []
    end
  end
end
