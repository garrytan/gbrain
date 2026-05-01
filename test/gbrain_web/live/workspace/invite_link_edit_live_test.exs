defmodule GBrainWeb.Workspace.InviteLinkEditLiveTest do
  use GBrainWeb.ConnCase, async: true

  import Phoenix.LiveViewTest
  import GBrain.TestHelpers
  alias GBrain.Orgs

  defp session_as(conn, user) do
    Phoenix.ConnTest.init_test_session(conn, %{user_id: user.id})
  end

  defp setup_link(opts \\ []) do
    admin = user_fixture()
    org = org_fixture(creator: admin)
    label = Keyword.get(opts, :label)
    attrs = if label, do: %{"label" => label}, else: %{}
    {:ok, link} = Orgs.create_invite_link(org, admin, attrs)
    %{admin: admin, org: org, link: link}
  end

  describe "access control" do
    test "anonymous user is redirected to /", %{conn: conn} do
      %{org: org, link: link} = setup_link()

      assert {:error, {:redirect, %{to: "/"}}} =
               live(conn, ~p"/workspace/orgs/#{org.id}/members/invite-links/#{link.id}/edit")
    end

    test "non-member is redirected to /workspace", %{conn: conn} do
      %{org: org, link: link} = setup_link()
      other = user_fixture()

      assert {:error, {:redirect, %{to: "/workspace"}}} =
               live(
                 session_as(conn, other),
                 ~p"/workspace/orgs/#{org.id}/members/invite-links/#{link.id}/edit"
               )
    end

    test "non-admin member bounces back to /members", %{conn: conn} do
      %{org: org, link: link} = setup_link()
      member = user_fixture()
      {:ok, _} = Orgs.add_member(org, member, :member)

      assert {:error, {:redirect, %{to: path}}} =
               live(
                 session_as(conn, member),
                 ~p"/workspace/orgs/#{org.id}/members/invite-links/#{link.id}/edit"
               )

      assert path == "/workspace/orgs/#{org.id}/members"
    end

    test "link from a different org redirects (cross-org safety)", %{conn: conn} do
      admin_a = user_fixture()
      org_a = org_fixture(creator: admin_a)
      admin_b = user_fixture()
      org_b = org_fixture(creator: admin_b)
      {:ok, link_b} = Orgs.create_invite_link(org_b, admin_b)

      assert {:error, {:redirect, %{to: path}}} =
               live(
                 session_as(conn, admin_a),
                 ~p"/workspace/orgs/#{org_a.id}/members/invite-links/#{link_b.id}/edit"
               )

      assert path == "/workspace/orgs/#{org_a.id}/members"
    end

    test "garbage link id redirects", %{conn: conn} do
      admin = user_fixture()
      org = org_fixture(creator: admin)

      assert {:error, {:redirect, %{to: path}}} =
               live(
                 session_as(conn, admin),
                 ~p"/workspace/orgs/#{org.id}/members/invite-links/not-a-real-id/edit"
               )

      assert path == "/workspace/orgs/#{org.id}/members"
    end
  end

  describe "render" do
    test "shows URL, approval-mode summary, lifecycle dates", %{conn: conn} do
      admin = user_fixture(email: "admin@acme.com")
      org = org_fixture(creator: admin)

      {:ok, link} =
        Orgs.create_invite_link(org, admin, %{
          "label" => "Engineering",
          "auto_approve_domain" => "acme.com"
        })

      {:ok, _view, html} =
        live(
          session_as(conn, admin),
          ~p"/workspace/orgs/#{org.id}/members/invite-links/#{link.id}/edit"
        )

      assert html =~ link.token
      assert html =~ "@acme.com"
      assert html =~ "Engineering"
      assert html =~ "Created"
    end
  end

  describe "save (label edit)" do
    test "updates the label", %{conn: conn} do
      %{admin: admin, org: org, link: link} = setup_link(label: "old")

      {:ok, view, _html} =
        live(
          session_as(conn, admin),
          ~p"/workspace/orgs/#{org.id}/members/invite-links/#{link.id}/edit"
        )

      view |> form("form", invite: %{label: "new label"}) |> render_submit()

      assert Orgs.get_invite_link(link.id).label == "new label"
    end

    test "blank label falls back to the sensible default", %{conn: conn} do
      %{admin: admin, org: org, link: link} = setup_link(label: "had a label")

      {:ok, view, _html} =
        live(
          session_as(conn, admin),
          ~p"/workspace/orgs/#{org.id}/members/invite-links/#{link.id}/edit"
        )

      view |> form("form", invite: %{label: "  "}) |> render_submit()

      assert Orgs.get_invite_link(link.id).label == Orgs.default_invite_link_label()
    end
  end

  describe "save (approval mode)" do
    test "switching to manual clears auto_approve_domain", %{conn: conn} do
      admin = user_fixture(email: "admin@acme.com")
      org = org_fixture(creator: admin)

      {:ok, link} =
        Orgs.create_invite_link(org, admin, %{"auto_approve_domain" => "acme.com"})

      {:ok, view, _html} =
        live(
          session_as(conn, admin),
          ~p"/workspace/orgs/#{org.id}/members/invite-links/#{link.id}/edit"
        )

      view |> form("form", invite: %{mode: "manual"}) |> render_submit()

      assert is_nil(Orgs.get_invite_link(link.id).auto_approve_domain)
    end

    test "switching to other_domain saves the typed domain", %{conn: conn} do
      admin = user_fixture(email: "admin@acme.com")
      org = org_fixture(creator: admin)
      {:ok, link} = Orgs.create_invite_link(org, admin)

      {:ok, view, _html} =
        live(
          session_as(conn, admin),
          ~p"/workspace/orgs/#{org.id}/members/invite-links/#{link.id}/edit"
        )

      # Flip into other_domain mode so the input renders.
      view |> form("form", invite: %{mode: "other_domain"}) |> render_change()

      view
      |> form("form", invite: %{mode: "other_domain", other_domain: "Partner.IO "})
      |> render_submit()

      assert Orgs.get_invite_link(link.id).auto_approve_domain == "partner.io"
    end

    test "switching to work_domain uses the admin's email domain", %{conn: conn} do
      admin = user_fixture(email: "admin@acme.com")
      org = org_fixture(creator: admin)
      {:ok, link} = Orgs.create_invite_link(org, admin)

      {:ok, view, _html} =
        live(
          session_as(conn, admin),
          ~p"/workspace/orgs/#{org.id}/members/invite-links/#{link.id}/edit"
        )

      view |> form("form", invite: %{mode: "work_domain"}) |> render_submit()

      assert Orgs.get_invite_link(link.id).auto_approve_domain == "acme.com"
    end

    test "invalid other_domain surfaces an error and doesn't save", %{conn: conn} do
      admin = user_fixture(email: "admin@acme.com")
      org = org_fixture(creator: admin)
      {:ok, link} = Orgs.create_invite_link(org, admin)
      original = link.auto_approve_domain

      {:ok, view, _html} =
        live(
          session_as(conn, admin),
          ~p"/workspace/orgs/#{org.id}/members/invite-links/#{link.id}/edit"
        )

      view |> form("form", invite: %{mode: "other_domain"}) |> render_change()

      view
      |> form("form", invite: %{mode: "other_domain", other_domain: "not a domain"})
      |> render_submit()

      assert Orgs.get_invite_link(link.id).auto_approve_domain == original
    end
  end

  describe "save (expires_on)" do
    test "updates expires_at to the picked date", %{conn: conn} do
      %{admin: admin, org: org, link: link} = setup_link()

      {:ok, view, _html} =
        live(
          session_as(conn, admin),
          ~p"/workspace/orgs/#{org.id}/members/invite-links/#{link.id}/edit"
        )

      view |> form("form", invite: %{expires_on: "2030-06-15"}) |> render_submit()

      reloaded = Orgs.get_invite_link(link.id)
      assert reloaded.expires_at
      assert Date.to_iso8601(DateTime.to_date(reloaded.expires_at)) == "2030-06-15"
    end

    test "garbage date shows an error and leaves expires_at unchanged", %{conn: conn} do
      %{admin: admin, org: org, link: link} = setup_link()
      original = link.expires_at

      {:ok, view, _html} =
        live(
          session_as(conn, admin),
          ~p"/workspace/orgs/#{org.id}/members/invite-links/#{link.id}/edit"
        )

      html =
        view
        |> form("form", invite: %{expires_on: "not-a-date"})
        |> render_submit()

      assert html =~ "must be a date"
      assert Orgs.get_invite_link(link.id).expires_at == original
    end
  end

  describe "disable / re-enable" do
    test "disable button toggles disabled_at and records the admin", %{conn: conn} do
      %{admin: admin, org: org, link: link} = setup_link()

      {:ok, view, _html} =
        live(
          session_as(conn, admin),
          ~p"/workspace/orgs/#{org.id}/members/invite-links/#{link.id}/edit"
        )

      view |> element("button[phx-click=disable]") |> render_click()

      reloaded = Orgs.get_invite_link(link.id)
      assert reloaded.disabled_at
      assert reloaded.disabled_by_user_id == admin.id
    end

    test "re-enable button clears disabled_at", %{conn: conn} do
      %{admin: admin, org: org, link: link} = setup_link()
      {:ok, _} = Orgs.disable_invite_link(link, admin)

      {:ok, view, _html} =
        live(
          session_as(conn, admin),
          ~p"/workspace/orgs/#{org.id}/members/invite-links/#{link.id}/edit"
        )

      view |> element("button[phx-click=enable]") |> render_click()

      assert is_nil(Orgs.get_invite_link(link.id).disabled_at)
    end

    test "active link shows Disable button, not Re-enable", %{conn: conn} do
      %{admin: admin, org: org, link: link} = setup_link()

      {:ok, _view, html} =
        live(
          session_as(conn, admin),
          ~p"/workspace/orgs/#{org.id}/members/invite-links/#{link.id}/edit"
        )

      assert html =~ "Disable link"
      refute html =~ "Re-enable link"
    end

    test "disabled link shows Re-enable button, not Disable", %{conn: conn} do
      %{admin: admin, org: org, link: link} = setup_link()
      {:ok, _} = Orgs.disable_invite_link(link, admin)

      {:ok, _view, html} =
        live(
          session_as(conn, admin),
          ~p"/workspace/orgs/#{org.id}/members/invite-links/#{link.id}/edit"
        )

      assert html =~ "Re-enable link"
      refute html =~ "Disable link"
    end
  end
end
