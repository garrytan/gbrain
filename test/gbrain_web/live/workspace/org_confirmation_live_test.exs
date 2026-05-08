defmodule GBrainWeb.Workspace.OrgConfirmationLiveTest do
  use GBrainWeb.ConnCase, async: true

  import Phoenix.LiveViewTest
  import GBrain.TestHelpers
  alias GBrain.Orgs

  defp session_as(conn, user) do
    Phoenix.ConnTest.init_test_session(conn, %{user_id: user.id})
  end

  describe "access control" do
    test "anonymous user is redirected to /", %{conn: conn} do
      org = org_fixture(name: "Acme")

      assert {:error, {:redirect, %{to: "/"}}} =
               live(conn, ~p"/workspace/orgs/#{org.id}/confirmation")
    end

    test "non-member is bounced to /workspace", %{conn: conn} do
      org = org_fixture(name: "Acme")
      stranger = user_fixture()

      assert {:error, {:redirect, %{to: "/workspace"}}} =
               live(session_as(conn, stranger), ~p"/workspace/orgs/#{org.id}/confirmation")
    end

    test "non-admin member is redirected to the dashboard", %{conn: conn} do
      admin = user_fixture()
      org = org_fixture(creator: admin, name: "Acme")
      member = user_fixture()
      {:ok, _} = Orgs.add_member(org, member, :member)

      assert {:error, {:redirect, %{to: to}}} =
               live(session_as(conn, member), ~p"/workspace/orgs/#{org.id}/confirmation")

      assert to == "/workspace/orgs/#{org.id}"
    end

    test "unknown intent is redirected to settings", %{conn: conn} do
      admin = user_fixture()
      org = org_fixture(creator: admin)

      assert {:error, {:redirect, %{to: to}}} =
               live(
                 session_as(conn, admin),
                 ~p"/workspace/orgs/#{org.id}/confirmation?intent=bogus"
               )

      assert to == "/workspace/orgs/#{org.id}/settings"
    end
  end

  describe "render — awaiting" do
    test "shows the confirmation form with type-the-name challenge", %{conn: conn} do
      admin = user_fixture()
      org = org_fixture(creator: admin, name: "Acme Corp")

      {:ok, _lv, html} =
        live(session_as(conn, admin), ~p"/workspace/orgs/#{org.id}/confirmation?intent=destroy")

      assert html =~ "Delete Acme Corp?"
      # The component prompts the user to type the org name.
      assert html =~ ~s|<span class="font-mono">Acme Corp</span>|
      assert html =~ "What confirming will do"
    end

    test "consequences mention brain count + permanent destruction", %{conn: conn} do
      admin = user_fixture()
      org = org_fixture(creator: admin)
      _b1 = harness_fixture(org)
      _b2 = harness_fixture(org)

      {:ok, _lv, html} =
        live(session_as(conn, admin), ~p"/workspace/orgs/#{org.id}/confirmation")

      assert html =~ "2 brains"
      assert html =~ "Cannot be undone"
    end
  end

  describe "submit" do
    setup %{conn: conn} do
      admin = user_fixture()
      org = org_fixture(creator: admin, name: "Acme Corp")
      harness = harness_fixture(org, name: "Watch SF")
      {:ok, conn: session_as(conn, admin), admin: admin, org: org, harness: harness}
    end

    test "answer=yes with matching name marks org deleting and switches to watch mode", %{
      conn: conn,
      org: org,
      harness: _harness
    } do
      {:ok, lv, _} = live(conn, ~p"/workspace/orgs/#{org.id}/confirmation")

      html =
        lv
        |> form("form", confirmation: %{confirmation_text: "Acme Corp", answer: "yes"})
        |> render_submit()

      # Watch mode UI.
      assert html =~ "Deleting Acme Corp"
      assert html =~ "Tearing down"
      refute html =~ "What confirming will do"

      # Org row marked for deletion.
      assert %{deleting_at: %DateTime{}} = Orgs.get(org.id)

      # Per-brain delete jobs enqueued, plus the org-level worker.
      jobs = GBrain.Repo.all(Oban.Job)
      workers = Enum.map(jobs, & &1.worker)
      assert "GBrain.Workers.DeleteHarness" in workers
      assert "GBrain.Workers.DeleteOrg" in workers
    end

    test "answer=yes with mismatched name does NOT enqueue", %{conn: conn, org: org} do
      {:ok, lv, _} = live(conn, ~p"/workspace/orgs/#{org.id}/confirmation")

      _ =
        lv
        |> form("form", confirmation: %{confirmation_text: "wrong", answer: "yes"})
        |> render_submit()

      assert GBrain.Repo.all(Oban.Job) == []
      assert is_nil(Orgs.get(org.id).deleting_at)
    end

    test "watcher renders the done state with a 'Back to workspaces' button", %{
      conn: conn,
      org: org
    } do
      {:ok, lv, _} = live(conn, ~p"/workspace/orgs/#{org.id}/confirmation")

      lv
      |> form("form", confirmation: %{confirmation_text: "Acme Corp", answer: "yes"})
      |> render_submit()

      # Simulate the org-level broadcast that fires after Orgs.delete/1
      # deletes the row. We do NOT auto-redirect — accessibility — so
      # the LV stays mounted and renders a button the user clicks.
      send(lv.pid, {:org_event, :status, :deleted})

      html = render(lv)
      assert html =~ "Acme Corp deleted"
      assert html =~ "has been deleted"
      assert html =~ "Back to your workspaces"
      assert html =~ ~s|href="/workspace"|
    end
  end
end
