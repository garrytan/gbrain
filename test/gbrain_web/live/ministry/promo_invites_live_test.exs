defmodule GBrainWeb.Ministry.PromoInvitesLiveTest do
  @moduledoc """
  Render + listing coverage for `/ministry/invites`. This LV is
  display-only (no event handlers) — the tests below pin the auth
  gate, the empty-list copy, and every per-row branch (outstanding
  vs redeemed, label fallback, ordering, navigate targets).

  The chrome smoke test in `ministry_chrome_test.exs` only hits the
  empty-list path; everything past `@links != []` needs real
  `PromoLink` rows.
  """
  use GBrainWeb.ConnCase, async: false

  import Phoenix.LiveViewTest
  import GBrain.TestHelpers

  alias GBrain.Promos.PromoLink
  alias GBrain.Repo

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

  defp insert_promo!(attrs) do
    %PromoLink{
      token: "tok-#{System.unique_integer([:positive])}",
      plan_id: "bring-your-own-key",
      trial_days: 30,
      label: nil,
      redeemed_at: nil,
      redeemed_by_user_id: nil
    }
    |> Map.merge(Map.new(attrs))
    |> Repo.insert!()
  end

  describe "auth" do
    test "anonymous → 404 (admin section is invisible)", %{conn: conn} do
      assert get(conn, ~p"/ministry/invites").status == 404
    end

    test "non-admin signed-in user → 404", %{conn: conn} do
      stranger = user_fixture()
      conn = signed_in(conn, stranger)
      assert get(conn, ~p"/ministry/invites").status == 404
    end
  end

  describe "empty list" do
    test "renders the empty-state copy + 'mint your first batch' CTA",
         %{conn: conn, admin: admin} do
      {:ok, _view, html} = live(signed_in(conn, admin), ~p"/ministry/invites")

      assert html =~ "No invites minted yet"
      assert html =~ "Mint your first batch"
      # The empty state replaces the table — make sure we didn't render
      # an empty `<table>` at the same time.
      refute html =~ ~s(<thead)
    end

    test "the page-action '+ New invites' link points at /invites/new",
         %{conn: conn, admin: admin} do
      {:ok, _view, html} = live(signed_in(conn, admin), ~p"/ministry/invites")

      assert html =~ "+ New invites"
      assert html =~ ~s(href="/ministry/invites/new")
    end
  end

  describe "list with rows" do
    test "renders one row per minted link with id, plan, trial, label",
         %{conn: conn, admin: admin} do
      link =
        insert_promo!(
          label: "Garry — civic researchers cohort",
          plan_id: "explorer",
          trial_days: 14
        )

      {:ok, _view, html} = live(signed_in(conn, admin), ~p"/ministry/invites")

      # Table chrome is present now that we have rows.
      assert html =~ ~s(<thead)
      assert html =~ "Garry — civic researchers cohort"
      assert html =~ "explorer"
      assert html =~ "14d"
      assert html =~ to_string(link.id)
      # Each row links to its detail page.
      assert html =~ ~s(href="/ministry/invites/#{link.id}")
      refute html =~ "No invites minted yet"
    end

    test "renders '(no label)' when the link has a nil label",
         %{conn: conn, admin: admin} do
      insert_promo!(label: nil, plan_id: "bring-your-own-key", trial_days: 30)

      {:ok, _view, html} = live(signed_in(conn, admin), ~p"/ministry/invites")
      assert html =~ "(no label)"
    end

    test "lists multiple rows newest-first by inserted_at",
         %{conn: conn, admin: admin} do
      # Insert with explicit timestamps so ordering is deterministic.
      old =
        insert_promo!(
          label: "older-batch",
          inserted_at: ~U[2024-01-01 00:00:00.000000Z],
          updated_at: ~U[2024-01-01 00:00:00.000000Z]
        )

      new =
        insert_promo!(
          label: "newer-batch",
          inserted_at: ~U[2026-05-01 00:00:00.000000Z],
          updated_at: ~U[2026-05-01 00:00:00.000000Z]
        )

      {:ok, _view, html} = live(signed_in(conn, admin), ~p"/ministry/invites")

      newer_pos = :binary.match(html, "newer-batch") |> elem(0)
      older_pos = :binary.match(html, "older-batch") |> elem(0)

      assert newer_pos < older_pos,
             "expected newer-batch (id=#{new.id}) to render above older-batch (id=#{old.id})"
    end
  end

  describe "status badge — per-row branches" do
    test "an unredeemed link renders the 'outstanding' badge",
         %{conn: conn, admin: admin} do
      insert_promo!(label: "still-out")

      {:ok, _view, html} = live(signed_in(conn, admin), ~p"/ministry/invites")
      assert html =~ "outstanding"
      refute html =~ "redeemed"
    end

    test "a redeemed link renders 'redeemed <when> · <email>'",
         %{conn: conn, admin: admin} do
      redeemer = user_fixture(email: "redeemer-#{System.unique_integer([:positive])}@example.com")
      redeemed_at = ~U[2026-04-15 09:30:00.000000Z]

      insert_promo!(
        label: "claimed-batch",
        redeemed_at: redeemed_at,
        redeemed_by_user_id: redeemer.id
      )

      {:ok, _view, html} = live(signed_in(conn, admin), ~p"/ministry/invites")

      assert html =~ "redeemed 2026-04-15 09:30 UTC"
      assert html =~ redeemer.email
      refute html =~ "outstanding"
    end

    test "both branches coexist when one link is redeemed and one isn't",
         %{conn: conn, admin: admin} do
      redeemer = user_fixture(email: "claimer-#{System.unique_integer([:positive])}@example.com")

      insert_promo!(label: "still-open")

      insert_promo!(
        label: "already-claimed",
        redeemed_at: ~U[2026-03-01 12:00:00.000000Z],
        redeemed_by_user_id: redeemer.id
      )

      {:ok, _view, html} = live(signed_in(conn, admin), ~p"/ministry/invites")

      assert html =~ "outstanding"
      assert html =~ "redeemed 2026-03-01 12:00 UTC"
      assert html =~ redeemer.email
      assert html =~ "still-open"
      assert html =~ "already-claimed"
    end
  end
end
