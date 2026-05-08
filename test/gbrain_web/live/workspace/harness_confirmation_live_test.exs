defmodule GBrainWeb.Workspace.HarnessConfirmationLiveTest do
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
      harness = harness_fixture(org_fixture())

      assert {:error, {:redirect, %{to: "/"}}} =
               live(conn, ~p"/workspace/harnesses/#{harness.id}/confirmation")
    end

    test "non-admin member is redirected to org dashboard with flash", %{conn: conn} do
      org = org_fixture()
      harness = harness_fixture(org)
      member = member_user!(org)

      assert {:error, {:redirect, %{to: path, flash: flash}}} =
               live(session_as(conn, member), ~p"/workspace/harnesses/#{harness.id}/confirmation")

      assert path == ~p"/workspace/orgs/#{org.id}"
      assert flash["error"] =~ "admins"
    end

    test "non-member is redirected", %{conn: conn} do
      other = user_fixture()
      harness = harness_fixture(org_fixture())

      assert {:error, {:redirect, %{to: "/workspace"}}} =
               live(session_as(conn, other), ~p"/workspace/harnesses/#{harness.id}/confirmation")
    end

    test "unknown intent param is rejected", %{conn: conn} do
      org = org_fixture()
      harness = harness_fixture(org)
      admin = admin_user(org)

      assert {:error, {:redirect, %{to: "/workspace"}}} =
               live(
                 session_as(conn, admin),
                 ~p"/workspace/harnesses/#{harness.id}/confirmation?intent=eat"
               )
    end
  end

  describe "render" do
    setup %{conn: conn} do
      org = org_fixture()
      harness = harness_fixture(org, %{name: "Watch SF"})

      conn = session_as(conn, admin_user(org))
      {:ok, conn: conn, org: org, harness: harness}
    end

    test "shows the consequences list and the brain name as the subject", %{
      conn: conn,
      harness: harness
    } do
      {:ok, _lv, html} = live(conn, ~p"/workspace/harnesses/#{harness.id}/confirmation")

      assert html =~ "Destroy Watch SF?"
      # Consequences must be enumerated, not summarized.
      assert html =~ "permanently destroyed"
      assert html =~ "chat history"
      assert html =~ "Stripe subscription is canceled"
      assert html =~ "Other harnesses in this org are unaffected"
    end

    test "Confirm button is disabled until brain name is typed", %{conn: conn, harness: harness} do
      {:ok, lv, html} = live(conn, ~p"/workspace/harnesses/#{harness.id}/confirmation")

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
      harness = harness_fixture(org, %{name: "Watch SF"})
      conn = session_as(conn, admin_user(org))
      {:ok, conn: conn, org: org, harness: harness}
    end

    test "answer=yes with matching name enqueues DeleteHarness and switches to watch mode", %{
      conn: conn,
      harness: harness
    } do
      {:ok, lv, _} = live(conn, ~p"/workspace/harnesses/#{harness.id}/confirmation")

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
      assert [%Oban.Job{worker: "GBrain.Workers.DeleteHarness", args: args}] =
               GBrain.Repo.all(Oban.Job)

      assert args["harness_id"] == harness.id
      assert is_integer(args["confirmed_by_user_id"])
    end

    test "watcher renders the done state with a 'Back to {org}' button", %{
      conn: conn,
      org: org,
      harness: harness
    } do
      {:ok, lv, _} = live(conn, ~p"/workspace/harnesses/#{harness.id}/confirmation")

      lv
      |> form("form", confirmation: %{confirmation_text: "Watch SF", answer: "yes"})
      |> render_submit()

      # Simulate the broadcast that fires after Harnesses.delete/2 deletes
      # the row. The LV stays mounted and renders a button — we don't
      # auto-redirect (accessibility).
      send(lv.pid, {:harness_event, :status, :destroyed})

      html = render(lv)
      assert html =~ "Watch SF destroyed"
      assert html =~ "has been destroyed"
      assert html =~ ~s|href="/workspace/orgs/#{org.id}"|
    end

    test "answer=yes with mismatched name does NOT enqueue and brain stays put", %{
      conn: conn,
      harness: harness
    } do
      {:ok, lv, _} = live(conn, ~p"/workspace/harnesses/#{harness.id}/confirmation")

      _ =
        lv
        |> form("form", confirmation: %{confirmation_text: "wrong", answer: "yes"})
        |> render_submit()

      assert GBrain.Repo.all(Oban.Job) == []
      assert GBrain.Harnesses.get(harness.id)
    end
  end
end
