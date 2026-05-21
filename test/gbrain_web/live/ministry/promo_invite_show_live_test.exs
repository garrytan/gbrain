defmodule GBrainWeb.Ministry.PromoInviteShowLiveTest do
  @moduledoc """
  Coverage for the per-invite detail page at `/ministry/invites/:id`.
  Exercises the not-found / non-integer redirect branches and both
  redeemed / unredeemed status renders.
  """
  use GBrainWeb.ConnCase, async: false

  import Phoenix.LiveViewTest
  import GBrain.TestHelpers

  alias GBrain.Promos.PromoLink
  alias GBrain.Repo

  setup %{conn: conn} do
    admin = user_fixture(email: "admin-#{System.unique_integer([:positive])}@example.com")
    Application.put_env(:gbrain, :admin_emails, [admin.email])

    conn =
      conn
      |> Phoenix.ConnTest.init_test_session(%{})
      |> Plug.Conn.put_session(:user_id, admin.id)

    on_exit(fn -> Application.delete_env(:gbrain, :admin_emails) end)

    %{conn: conn, admin: admin}
  end

  # Insert a PromoLink directly so we can pin token/label/plan_id/etc.
  # without going through `Promos.mint/1` (which randomizes the token).
  defp insert_link!(attrs) do
    defaults = %{
      token: "tok-#{System.unique_integer([:positive])}",
      label: "Test invite",
      plan_id: "bring-your-own-key",
      trial_days: 30
    }

    %PromoLink{}
    |> Ecto.Changeset.change(Map.merge(defaults, Map.new(attrs)))
    |> Repo.insert!()
  end

  describe "not-found / invalid id branches" do
    test "nonexistent id redirects to /ministry/invites", %{conn: conn} do
      assert {:error, {:live_redirect, %{to: "/ministry/invites", flash: flash}}} =
               live(conn, ~p"/ministry/invites/999999")

      assert flash["error"] =~ "doesn't exist"
    end

    test "non-integer id redirects to /ministry/invites", %{conn: conn} do
      # The mount clause `Integer.parse(id)` returns :error for "abc"
      # (or anything that doesn't start with digits); we should still
      # redirect cleanly rather than crash.
      assert {:error, {:live_redirect, %{to: "/ministry/invites", flash: flash}}} =
               live(conn, ~p"/ministry/invites/abc")

      assert flash["error"] =~ "doesn't exist"
    end

    test "id with trailing garbage redirects (Integer.parse partial match rejected)",
         %{conn: conn} do
      # `Integer.parse("12abc")` returns `{12, "abc"}` — the mount only
      # accepts `{n, ""}`, so this should hit the not-found branch.
      assert {:error, {:live_redirect, %{to: "/ministry/invites"}}} =
               live(conn, ~p"/ministry/invites/12abc")
    end
  end

  describe "unredeemed link" do
    setup do
      link =
        insert_link!(%{
          token: "outstanding-token-xyz",
          label: "for jamie",
          plan_id: "bring-your-own-key",
          trial_days: 30
        })

      %{link: link}
    end

    test "renders the redemption URL with host + token", %{conn: conn, link: link} do
      {:ok, _lv, html} = live(conn, ~p"/ministry/invites/#{link.id}")

      host = GBrainWeb.Endpoint.url() |> String.trim_trailing("/")
      assert html =~ "#{host}/gratis/#{link.token}"
    end

    test "renders plan, trial, label, and minted-at metadata", %{conn: conn, link: link} do
      {:ok, _lv, html} = live(conn, ~p"/ministry/invites/#{link.id}")

      assert html =~ "bring-your-own-key"
      assert html =~ "30 days"
      assert html =~ "for jamie"
      # The minted-at is rendered via Calendar.strftime; just assert
      # the year shows up (full timestamp is asserted in the helper test
      # below).
      year = link.inserted_at |> DateTime.to_date() |> Map.get(:year) |> Integer.to_string()
      assert html =~ year
    end

    test "renders 'Outstanding. Not yet redeemed.' status", %{conn: conn, link: link} do
      {:ok, _lv, html} = live(conn, ~p"/ministry/invites/#{link.id}")
      assert html =~ "Outstanding. Not yet redeemed."
      refute html =~ "Redeemed "
    end

    test "renders an em dash for a nil label", %{conn: conn} do
      link = insert_link!(%{label: nil, token: "no-label-tok"})

      {:ok, _lv, html} = live(conn, ~p"/ministry/invites/#{link.id}")
      # The page subtitle falls back to "(no label)" and the label
      # row in the metadata grid renders an em dash.
      assert html =~ "(no label)"
      assert html =~ "—"
    end

    test "page title includes the link id", %{conn: conn, link: link} do
      {:ok, lv, _html} = live(conn, ~p"/ministry/invites/#{link.id}")
      assert page_title(lv) =~ "##{link.id}"
    end
  end

  describe "redeemed link" do
    setup do
      redeemer =
        user_fixture(email: "redeemer-#{System.unique_integer([:positive])}@example.com")

      redeemed_at =
        DateTime.utc_now()
        |> DateTime.truncate(:microsecond)

      link =
        insert_link!(%{
          token: "burned-token-abc",
          label: "alpha customer",
          redeemed_at: redeemed_at,
          redeemed_by_user_id: redeemer.id
        })

      %{link: link, redeemer: redeemer, redeemed_at: redeemed_at}
    end

    test "renders the 'Redeemed <when>.' line", %{conn: conn, link: link, redeemed_at: at} do
      {:ok, _lv, html} = live(conn, ~p"/ministry/invites/#{link.id}")

      assert html =~ "Redeemed "
      # The mount formats via `Calendar.strftime(dt, "%Y-%m-%d %H:%M UTC")`.
      assert html =~ Calendar.strftime(at, "%Y-%m-%d %H:%M UTC")
      refute html =~ "Outstanding. Not yet redeemed."
    end

    test "renders the redeemer's email", %{conn: conn, link: link, redeemer: redeemer} do
      {:ok, _lv, html} = live(conn, ~p"/ministry/invites/#{link.id}")
      assert html =~ redeemer.email
    end

    test "still renders the redemption URL even after redemption",
         %{conn: conn, link: link} do
      # The URL is shown for record-keeping; once redeemed, /gratis/<token>
      # routes the original redeemer back to their harness.
      {:ok, _lv, html} = live(conn, ~p"/ministry/invites/#{link.id}")
      host = GBrainWeb.Endpoint.url() |> String.trim_trailing("/")
      assert html =~ "#{host}/gratis/#{link.token}"
    end
  end

  describe "auth gate" do
    test "non-admin signed-in user gets 404 from the section pipeline", %{conn: conn} do
      stranger = user_fixture(email: "stranger-#{System.unique_integer([:positive])}@example.com")

      link = insert_link!(%{token: "guarded-tok"})

      conn =
        conn
        |> Phoenix.ConnTest.init_test_session(%{})
        |> Plug.Conn.put_session(:user_id, stranger.id)

      conn = get(conn, ~p"/ministry/invites/#{link.id}")
      assert conn.status == 404
    end
  end
end
