defmodule GBrainWeb.Ministry.WaitlistLiveTest do
  @moduledoc """
  Pins the one event handler this LV exposes (`"approve"`) plus the
  `load_entries/1` data-shaping branches (empty vs populated, pending
  vs approved). Chrome mount is covered by `ChromeTest`.
  """
  use GBrainWeb.ConnCase, async: false

  import Phoenix.LiveViewTest
  import GBrain.TestHelpers

  alias GBrain.Repo
  alias GBrain.Waitlist.Entry

  setup do
    prior = Application.get_env(:gbrain, :admin_emails)
    admin_email = "admin-#{System.unique_integer([:positive])}@example.com"
    Application.put_env(:gbrain, :admin_emails, [admin_email])

    on_exit(fn ->
      if prior do
        Application.put_env(:gbrain, :admin_emails, prior)
      else
        Application.delete_env(:gbrain, :admin_emails)
      end
    end)

    admin = user_fixture(email: admin_email)
    {:ok, admin: admin}
  end

  defp signed_in(conn, user) do
    conn
    |> Phoenix.ConnTest.init_test_session(%{})
    |> Plug.Conn.put_session(:user_id, user.id)
  end

  defp insert_pending_entry!(user) do
    %{user_id: user.id, source: :post_signin}
    |> Entry.insert_changeset()
    |> Repo.insert!()
  end

  defp insert_approved_entry!(user, approver) do
    user
    |> insert_pending_entry!()
    |> Entry.approve_changeset(%{approved_by_id: approver.id})
    |> Repo.update!()
  end

  describe "mount / load_entries" do
    test "renders empty-state copy when there are no entries", %{conn: conn, admin: admin} do
      {:ok, _view, html} = live(signed_in(conn, admin), "/ministry/waitlist")

      assert html =~ "No pending entries."
      assert html =~ "No approved entries yet."
      assert html =~ "0 pending, 0 approved"
    end

    test "lists pending entries with an Approve button", %{conn: conn, admin: admin} do
      pending_user =
        user_fixture(email: "pending-#{System.unique_integer([:positive])}@example.com")

      insert_pending_entry!(pending_user)

      {:ok, _view, html} = live(signed_in(conn, admin), "/ministry/waitlist")

      assert html =~ pending_user.email
      assert html =~ "Approve"
      assert html =~ "1 pending, 0 approved"
      # populated → empty-state copy gone
      refute html =~ "No pending entries."
    end

    test "lists approved entries in the approved section", %{conn: conn, admin: admin} do
      approved_user =
        user_fixture(email: "approved-#{System.unique_integer([:positive])}@example.com")

      insert_approved_entry!(approved_user, admin)

      {:ok, _view, html} = live(signed_in(conn, admin), "/ministry/waitlist")

      assert html =~ approved_user.email
      assert html =~ admin.email
      assert html =~ "0 pending, 1 approved"
      refute html =~ "No approved entries yet."
    end
  end

  describe "handle_event \"approve\"" do
    test "flips entry status to :approved, records approver, and flashes", %{
      conn: conn,
      admin: admin
    } do
      pending_user =
        user_fixture(email: "pending-#{System.unique_integer([:positive])}@example.com")

      entry = insert_pending_entry!(pending_user)
      assert entry.status == :pending

      {:ok, view, _html} = live(signed_in(conn, admin), "/ministry/waitlist")

      view
      |> element("button[phx-click=\"approve\"][phx-value-id=\"#{entry.id}\"]")
      |> render_click()

      # Flash lives on the socket assigns; chrome layout doesn't render
      # it inline, so check via the LV's flash map.
      assert Phoenix.LiveViewTest.render(view) =~ pending_user.email
      assert assert_flash(view, :info) =~ "Approved #{pending_user.email}."

      reloaded = Repo.get!(Entry, entry.id)
      assert reloaded.status == :approved
      assert reloaded.approved_by_id == admin.id
      assert reloaded.approved_at != nil
    end

    defp assert_flash(view, kind) do
      # Pull the flash directly off the LV process's socket assigns.
      assigns = :sys.get_state(view.pid).socket.assigns
      Phoenix.Flash.get(assigns.flash, kind) || ""
    end

    test "after approval, the entry moves from pending to approved section", %{
      conn: conn,
      admin: admin
    } do
      pending_user =
        user_fixture(email: "moves-#{System.unique_integer([:positive])}@example.com")

      entry = insert_pending_entry!(pending_user)

      {:ok, view, html_before} = live(signed_in(conn, admin), "/ministry/waitlist")
      assert html_before =~ "1 pending, 0 approved"

      view
      |> element("button[phx-click=\"approve\"][phx-value-id=\"#{entry.id}\"]")
      |> render_click()

      html_after = render(view)
      assert html_after =~ "0 pending, 1 approved"
      # pending table gone, approved table populated
      assert html_after =~ "No pending entries."
      refute html_after =~ "No approved entries yet."
      # approver email appears in the approved row
      assert html_after =~ admin.email
    end
  end
end
