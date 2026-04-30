defmodule GBrainWeb.Workspace.BrainConfirmationLiveTest do
  use GBrainWeb.ConnCase, async: true

  import Phoenix.LiveViewTest
  import GBrain.TestHelpers

  alias GBrain.Accounts
  alias GBrain.Orgs.Membership
  alias GBrain.Repo

  defp session_as(conn, user) do
    Phoenix.ConnTest.init_test_session(conn, %{user_id: user.id})
  end

  defp member_user!(org) do
    user = user_fixture()

    %{org_id: org.id, user_id: user.id, role: :member}
    |> Membership.changeset()
    |> Repo.insert!()

    user
  end

  defp admin_user(org), do: Accounts.get_user(org.payor_user_id)

  describe "auth + access" do
    test "anonymous visit redirects home", %{conn: conn} do
      brain = brain_fixture(org_fixture())

      assert {:error, {:redirect, %{to: "/"}}} =
               live(conn, ~p"/workspace/brains/#{brain.id}/confirmation")
    end

    test "non-admin member is redirected to org dashboard with flash", %{conn: conn} do
      org = org_fixture()
      brain = brain_fixture(org)
      member = member_user!(org)

      assert {:error, {:redirect, %{to: path, flash: flash}}} =
               live(session_as(conn, member), ~p"/workspace/brains/#{brain.id}/confirmation")

      assert path == ~p"/workspace/orgs/#{org.id}"
      assert flash["error"] =~ "admins"
    end

    test "non-member is redirected", %{conn: conn} do
      other = user_fixture()
      brain = brain_fixture(org_fixture())

      assert {:error, {:redirect, %{to: "/workspace"}}} =
               live(session_as(conn, other), ~p"/workspace/brains/#{brain.id}/confirmation")
    end

    test "unknown intent param is rejected", %{conn: conn} do
      org = org_fixture()
      brain = brain_fixture(org)
      admin = admin_user(org)

      assert {:error, {:redirect, %{to: "/workspace"}}} =
               live(
                 session_as(conn, admin),
                 ~p"/workspace/brains/#{brain.id}/confirmation?intent=eat"
               )
    end
  end

  describe "render" do
    setup %{conn: conn} do
      org = org_fixture()
      brain = brain_fixture(org, %{name: "Watch SF"})

      conn = session_as(conn, admin_user(org))
      {:ok, conn: conn, org: org, brain: brain}
    end

    test "shows the consequences list and the brain name as the subject", %{
      conn: conn,
      brain: brain
    } do
      {:ok, _lv, html} = live(conn, ~p"/workspace/brains/#{brain.id}/confirmation")

      assert html =~ "Destroy Watch SF?"
      # Consequences must be enumerated, not summarized.
      assert html =~ "permanently destroyed"
      assert html =~ "chat history"
      assert html =~ "Stripe subscription is canceled"
      assert html =~ "Other brains in this org are unaffected"
    end

    test "Confirm button is disabled until brain name is typed", %{conn: conn, brain: brain} do
      {:ok, lv, html} = live(conn, ~p"/workspace/brains/#{brain.id}/confirmation")

      # The button has Tailwind `disabled:` classes regardless of state,
      # so we can't grep for the bare substring "disabled". Match the
      # HTML attribute: `disabled` as a whole word (so `disabled:` in
      # class lists doesn't match), inside a <button> tag.
      disabled_button_re = ~r/<button[^>]*\bdisabled(?!:)[^>]*>/

      assert html =~ disabled_button_re

      # Wrong name typed → still disabled.
      wrong =
        lv
        |> form("form", confirmation: %{confirmation_text: "wrong name"})
        |> render_change()

      assert wrong =~ disabled_button_re

      # Exact name typed → enabled.
      enabled =
        lv
        |> form("form", confirmation: %{confirmation_text: "Watch SF"})
        |> render_change()

      refute enabled =~ disabled_button_re
    end
  end

  describe "submit" do
    setup %{conn: conn} do
      org = org_fixture()
      brain = brain_fixture(org, %{name: "Watch SF"})
      conn = session_as(conn, admin_user(org))
      {:ok, conn: conn, org: org, brain: brain}
    end

    test "answer=yes with matching name enqueues DeleteBrain and switches to watch mode", %{
      conn: conn,
      brain: brain
    } do
      {:ok, lv, _} = live(conn, ~p"/workspace/brains/#{brain.id}/confirmation")

      # Submitting no longer redirects — the LV stays mounted, switches
      # into watch mode, and waits for the brain row to disappear via
      # PubSub before redirecting to the org dashboard. We assert on the
      # watch-mode UI here; redirect-after-destroy is exercised by
      # send-message tests that simulate the broadcast.
      html =
        lv
        |> form("form", confirmation: %{confirmation_text: "Watch SF", answer: "yes"})
        |> render_submit()

      assert html =~ "Destroying Watch SF"
      assert html =~ "Tearing down"
      refute html =~ "What confirming will do"

      # Worker enqueued (Oban testing-mode keeps it pending).
      assert [%Oban.Job{worker: "GBrain.Workers.DeleteBrain", args: args}] =
               GBrain.Repo.all(Oban.Job)

      assert args["brain_id"] == brain.id
      assert is_integer(args["confirmed_by_user_id"])
    end

    test "watcher redirects to the org dashboard once the :destroyed event arrives", %{
      conn: conn,
      org: org,
      brain: brain
    } do
      {:ok, lv, _} = live(conn, ~p"/workspace/brains/#{brain.id}/confirmation")

      lv
      |> form("form", confirmation: %{confirmation_text: "Watch SF", answer: "yes"})
      |> render_submit()

      # Simulate the broadcast that fires after Brains.delete/2 deletes
      # the row. The LV is subscribed to the brain topic; receiving
      # `:destroyed` flips it to :done and schedules a redirect.
      send(lv.pid, {:brain_event, :status, :destroyed})

      assert render(lv) =~ "Destroyed Watch SF"

      # Redirect is scheduled with Process.send_after (1500ms). Give
      # the LV time to fire it.
      assert_redirect(lv, ~p"/workspace/orgs/#{org.id}", 2_000)
    end

    test "answer=yes with mismatched name does NOT enqueue and brain stays put", %{
      conn: conn,
      brain: brain
    } do
      {:ok, lv, _} = live(conn, ~p"/workspace/brains/#{brain.id}/confirmation")

      _ =
        lv
        |> form("form", confirmation: %{confirmation_text: "wrong", answer: "yes"})
        |> render_submit()

      assert GBrain.Repo.all(Oban.Job) == []
      assert GBrain.Brains.get(brain.id)
    end
  end
end
