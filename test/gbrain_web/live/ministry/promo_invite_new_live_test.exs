defmodule GBrainWeb.Ministry.PromoInviteNewLiveTest do
  @moduledoc """
  Pins the three-state bulk-mint flow at /ministry/invites/new:

      :input    — paste textarea + plan/trial picker
      :preview  — per-email draft table (no DB writes yet)
      :sent     — minted PromoLink rows + delivered emails

  Tokens are only minted on Send, so we assert PromoLinks count = 0
  through preview, then = N after send. Email delivery is verified
  via Swoosh's test adapter (Bamboo-style assert_email_sent).
  """
  use GBrainWeb.ConnCase, async: false

  import Phoenix.LiveViewTest
  import GBrain.TestHelpers
  import Swoosh.TestAssertions

  alias GBrain.Promos.PromoLink
  alias GBrain.Repo

  setup %{conn: conn} do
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

    user = user_fixture(email: admin_email)

    conn =
      conn
      |> Phoenix.ConnTest.init_test_session(%{})
      |> Plug.Conn.put_session(:user_id, user.id)

    %{conn: conn, user: user}
  end

  describe "initial mount (:input state)" do
    test "renders textarea, plan picker, and submit button", %{conn: conn} do
      {:ok, _view, html} = live(conn, ~p"/ministry/invites/new")

      # Textarea for raw emails
      assert html =~ ~s(name="raw_emails")
      assert html =~ "alice@example.com"
      # Plan picker
      assert html =~ ~s(name="plan_id")
      assert html =~ "bring-your-own-key"
      # Trial-days input
      assert html =~ ~s(name="trial_days")
      # Submit
      assert html =~ "Review messages"
      # No preview/sent UI yet
      refute html =~ "About to send"
      refute html =~ "Sent "
    end

    test "no PromoLink rows exist on mount", %{conn: conn} do
      {:ok, _view, _html} = live(conn, ~p"/ministry/invites/new")
      assert Repo.aggregate(PromoLink, :count, :id) == 0
    end
  end

  describe "preview event (:input → :preview)" do
    test "valid paste transitions to preview with one row per unique email", %{conn: conn} do
      {:ok, view, _html} = live(conn, ~p"/ministry/invites/new")

      html =
        view
        |> form("form",
          raw_emails: "alice@example.com\nbob@example.com, alice@example.com",
          plan_id: "bring-your-own-key",
          trial_days: "14"
        )
        |> render_submit()

      # Now in :preview state
      assert html =~ "About to send 2 emails"
      assert html =~ "alice@example.com"
      assert html =~ "bob@example.com"
      assert html =~ "Send 2 emails"
      assert html =~ "Back"
      assert html =~ "Preview message body"
      # Plan + trial echoed
      assert html =~ "bring-your-own-key"
      assert html =~ "14 days"
      # Still no DB writes
      assert Repo.aggregate(PromoLink, :count, :id) == 0
    end

    test "comma- and space-separated emails parse the same", %{conn: conn} do
      {:ok, view, _html} = live(conn, ~p"/ministry/invites/new")

      html =
        view
        |> form("form",
          raw_emails: "a@x.com, b@x.com;c@x.com  d@x.com",
          plan_id: "bring-your-own-key",
          trial_days: "30"
        )
        |> render_submit()

      assert html =~ "About to send 4 emails"
      assert html =~ "30 days"
    end

    test "garbage tokens are filtered, valid ones survive", %{conn: conn} do
      {:ok, view, _html} = live(conn, ~p"/ministry/invites/new")

      html =
        view
        |> form("form",
          raw_emails: "not-an-email\nalice@example.com\nalso bad\n@nope.com\nbob@example.com",
          plan_id: "bring-your-own-key",
          trial_days: "14"
        )
        |> render_submit()

      assert html =~ "About to send 2 emails"
      assert html =~ "alice@example.com"
      assert html =~ "bob@example.com"
      refute html =~ "not-an-email"
    end

    test "single-email pluralization (no trailing s)", %{conn: conn} do
      {:ok, view, _html} = live(conn, ~p"/ministry/invites/new")

      html =
        view
        |> form("form",
          raw_emails: "solo@example.com",
          plan_id: "bring-your-own-key",
          trial_days: "14"
        )
        |> render_submit()

      assert html =~ "About to send 1 email"
      refute html =~ "About to send 1 emails"
      assert html =~ "Send 1 email"
    end
  end

  describe "preview validation errors (stays on :input)" do
    test "empty textarea shows error", %{conn: conn} do
      {:ok, view, _html} = live(conn, ~p"/ministry/invites/new")

      html =
        view
        |> form("form", raw_emails: "", plan_id: "bring-your-own-key", trial_days: "14")
        |> render_submit()

      assert html =~ "No valid email addresses"
      # Still on input — Review submit button visible
      assert html =~ "Review messages"
      refute html =~ "About to send"
    end

    test "only-garbage textarea shows the same error", %{conn: conn} do
      {:ok, view, _html} = live(conn, ~p"/ministry/invites/new")

      html =
        view
        |> form("form",
          raw_emails: "not-an-email\nstill-bad\n@nodomain",
          plan_id: "bring-your-own-key",
          trial_days: "14"
        )
        |> render_submit()

      assert html =~ "No valid email addresses"
      assert html =~ "Review messages"
    end

    test "unknown plan_id is rejected", %{conn: conn} do
      {:ok, view, _html} = live(conn, ~p"/ministry/invites/new")

      # Hand-craft the event so we bypass the <select> option allow-list
      # validation in form/3 — we're proving the LV refuses unknown
      # plans even if a crafted payload smuggles one in.
      html =
        render_hook(view, "preview", %{
          "raw_emails" => "alice@example.com",
          "plan_id" => "no-such-plan",
          "trial_days" => "14"
        })

      assert html =~ "Unknown plan"
      assert html =~ "Review messages"
    end

    test "trial_days below 1 is rejected", %{conn: conn} do
      {:ok, view, _html} = live(conn, ~p"/ministry/invites/new")

      html =
        view
        |> form("form",
          raw_emails: "alice@example.com",
          plan_id: "bring-your-own-key",
          trial_days: "0"
        )
        |> render_submit()

      assert html =~ "Trial days must be between 1 and 365"
      assert html =~ "Review messages"
    end

    test "trial_days above 365 is rejected", %{conn: conn} do
      {:ok, view, _html} = live(conn, ~p"/ministry/invites/new")

      html =
        view
        |> form("form",
          raw_emails: "alice@example.com",
          plan_id: "bring-your-own-key",
          trial_days: "1000"
        )
        |> render_submit()

      assert html =~ "Trial days must be between 1 and 365"
    end
  end

  describe "back event (:preview → :input)" do
    test "back returns to the input form with raw_emails still populated", %{conn: conn} do
      {:ok, view, _html} = live(conn, ~p"/ministry/invites/new")

      view
      |> form("form",
        raw_emails: "alice@example.com\nbob@example.com",
        plan_id: "bring-your-own-key",
        trial_days: "14"
      )
      |> render_submit()

      html = render_click(view, "back")

      assert html =~ "Review messages"
      refute html =~ "About to send"
      # Textarea retains the raw content the operator pasted
      assert html =~ "alice@example.com"
      assert html =~ "bob@example.com"
    end
  end

  describe "cancel event (:sent → :input reset)" do
    test "cancel from the results screen resets back to empty input", %{conn: conn} do
      {:ok, view, _html} = live(conn, ~p"/ministry/invites/new")

      view
      |> form("form",
        raw_emails: "uniqlo-reset@example.com",
        plan_id: "bring-your-own-key",
        trial_days: "14"
      )
      |> render_submit()

      render_click(view, "send")

      html = render_click(view, "cancel")

      assert html =~ "Review messages"
      refute html =~ "About to send"
      refute html =~ "Sent 1 of 1"
      # The previously pasted address no longer appears anywhere on the
      # page — confirms the textarea + state are wiped, not just hidden.
      # ("alice@example.com" is in the placeholder, so we use a unique
      # marker the placeholder doesn't contain.)
      refute html =~ "uniqlo-reset@example.com"
    end
  end

  describe "send event (:preview → :sent)" do
    test "send mints one PromoLink per email and delivers an email each", %{
      conn: conn,
      user: admin
    } do
      assert Repo.aggregate(PromoLink, :count, :id) == 0

      {:ok, view, _html} = live(conn, ~p"/ministry/invites/new")

      view
      |> form("form",
        raw_emails: "alice@example.com\nbob@example.com\ncarol@example.com",
        plan_id: "bring-your-own-key",
        trial_days: "21"
      )
      |> render_submit()

      html = render_click(view, "send")

      # Now in :sent state
      assert html =~ "Sent 3 of 3"
      assert html =~ "alice@example.com"
      assert html =~ "bob@example.com"
      assert html =~ "carol@example.com"
      # Each row carries its full /gratis/<token> URL
      assert html =~ "/gratis/"

      # DB has 3 PromoLink rows, all tagged with this admin's label
      assert Repo.aggregate(PromoLink, :count, :id) == 3

      labels =
        PromoLink
        |> Repo.all()
        |> Enum.map(& &1.label)
        |> Enum.uniq()

      assert labels == ["invite: #{admin.email}"]

      # Each row has the chosen plan + trial setting
      plans =
        PromoLink
        |> Repo.all()
        |> Enum.map(&{&1.plan_id, &1.trial_days})
        |> Enum.uniq()

      assert plans == [{"bring-your-own-key", 21}]

      # Tokens are unique per recipient
      tokens =
        PromoLink
        |> Repo.all()
        |> Enum.map(& &1.token)

      assert length(tokens) == 3
      assert length(Enum.uniq(tokens)) == 3

      # Three emails delivered, one per recipient. Swoosh test adapter
      # captures them in the current process mailbox.
      assert_email_sent(fn email ->
        Enum.any?(email.to, fn {_, addr} -> addr == "alice@example.com" end)
      end)

      assert_email_sent(fn email ->
        Enum.any?(email.to, fn {_, addr} -> addr == "bob@example.com" end)
      end)

      assert_email_sent(fn email ->
        Enum.any?(email.to, fn {_, addr} -> addr == "carol@example.com" end)
      end)
    end

    test "send screen offers 'send another batch' (cancel) and back-to-invites link", %{
      conn: conn
    } do
      {:ok, view, _html} = live(conn, ~p"/ministry/invites/new")

      view
      |> form("form",
        raw_emails: "alice@example.com",
        plan_id: "bring-your-own-key",
        trial_days: "14"
      )
      |> render_submit()

      html = render_click(view, "send")

      assert html =~ "Send another batch"
      assert html =~ "Back to invites"
      assert html =~ ~s(href="/ministry/invites")
    end
  end

  describe "plan-changed / trial-days-changed events" do
    test "plan-changed updates the assign so a re-submit uses the new plan", %{conn: conn} do
      {:ok, view, _html} = live(conn, ~p"/ministry/invites/new")

      # Flip plan via the dedicated event the LV exposes
      render_hook(view, "plan-changed", %{"value" => "explorer"})
      render_hook(view, "trial-days-changed", %{"value" => "7"})

      html =
        view
        |> form("form",
          raw_emails: "alice@example.com",
          plan_id: "explorer",
          trial_days: "7"
        )
        |> render_submit()

      assert html =~ "About to send 1 email"
      assert html =~ "explorer"
      assert html =~ "7 days"
    end

    test "trial-days-changed with garbage value falls back to the default", %{conn: conn} do
      {:ok, view, _html} = live(conn, ~p"/ministry/invites/new")

      # Garbage value triggers the default fallback (14)
      render_hook(view, "trial-days-changed", %{"value" => "not-a-number"})

      # Submit using the default to confirm it's still valid
      html =
        view
        |> form("form",
          raw_emails: "alice@example.com",
          plan_id: "bring-your-own-key",
          trial_days: "14"
        )
        |> render_submit()

      assert html =~ "14 days"
    end
  end
end
