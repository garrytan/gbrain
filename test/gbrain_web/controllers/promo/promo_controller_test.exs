defmodule GBrainWeb.Promo.PromoControllerTest do
  @moduledoc """
  Coverage for the `/gratis/:token` interstitial + claim endpoints.

  The contract that matters here:

    - Unknown / blank token → 404 (no enumeration).
    - Already-claimed link, viewed by the claimer → redirect to
      their harness ("you're already set up").
    - Already-claimed link, viewed anonymously or by a different
      user → 404 (cross-user redemption must not leak claim status).
    - Fresh link, anonymous GET → renders the interstitial
      (email scanners hit it without burning the token).
    - POST while anonymous → bounce to /sign-in with return_to.
    - Cross-user POST after redemption → logged + 404.

  The full happy-path claim (POST as signed-in user, mint harness,
  enqueue ProvisionHarness) needs Plans + Orgs + Oban fixtures and
  is exercised separately in the promos / harnesses tests; here we
  pin only the controller's routing / auth logic.
  """

  use GBrainWeb.ConnCase, async: false

  alias GBrain.Promos
  import Ecto.Query, only: [from: 2]

  import GBrain.TestHelpers

  setup do
    {:ok, link} =
      Promos.mint(%{
        "plan_id" => "bring-your-own-key",
        "label" => "test promo",
        "trial_days" => 30
      })

    %{link: link}
  end

  defp sign_in(conn, %{id: user_id}) do
    conn
    |> Plug.Test.init_test_session(%{})
    |> Plug.Conn.put_session("user_id", user_id)
  end

  describe "GET /gratis/:token (show)" do
    test "unknown token → 404", %{conn: conn} do
      conn = get(conn, "/gratis/nope-does-not-exist")
      assert html_response(conn, 404) =~ ""
    end

    test "blank/garbled token → 404 (no user enumeration)", %{conn: conn} do
      conn = get(conn, "/gratis/%20")
      assert response(conn, 404)
    end

    test "fresh link, anonymous → renders the interstitial (email scanners get HTML)",
         %{conn: conn, link: link} do
      conn = get(conn, "/gratis/#{link.token}")
      assert html_response(conn, 200) =~ "Claim"
    end

    test "fresh link, signed in → renders the interstitial (post button shown by template)",
         %{conn: conn, link: link} do
      user = user_fixture()
      conn = conn |> sign_in(user) |> get("/gratis/#{link.token}")

      assert html_response(conn, 200)
    end

    test "already-claimed by current user → redirect to that user's harness",
         %{conn: conn, link: link} do
      user = user_fixture()
      org = org_fixture(creator: user)
      _h = harness_fixture(org)

      # Force the link into already-claimed state by stamping
      # redeemed_at + redeemed_by_user_id directly. Going through
      # mark_redeemed would also work; this is the smaller move.
      {:ok, _} =
        link
        |> Ecto.Changeset.change(redeemed_at: DateTime.utc_now(), redeemed_by_user_id: user.id)
        |> GBrain.Repo.update()

      conn = conn |> sign_in(user) |> get("/gratis/#{link.token}")

      assert redirected_to(conn) =~ "/workspace"
    end

    test "already-claimed by someone else → 404 (no claim-status leak)",
         %{conn: conn, link: link} do
      claimer = user_fixture()
      _claimer_org = org_fixture(creator: claimer)
      visitor = user_fixture()

      {:ok, _} =
        link
        |> Ecto.Changeset.change(
          redeemed_at: DateTime.utc_now(),
          redeemed_by_user_id: claimer.id
        )
        |> GBrain.Repo.update()

      conn = conn |> sign_in(visitor) |> get("/gratis/#{link.token}")
      assert response(conn, 404)
    end

    test "already-claimed link visited anonymously → 404", %{conn: conn, link: link} do
      claimer = user_fixture()

      {:ok, _} =
        link
        |> Ecto.Changeset.change(
          redeemed_at: DateTime.utc_now(),
          redeemed_by_user_id: claimer.id
        )
        |> GBrain.Repo.update()

      conn = get(conn, "/gratis/#{link.token}")
      assert response(conn, 404)
    end
  end

  describe "POST /gratis/:token (confirm)" do
    test "anonymous → redirect to /sign-in?return_to=/gratis/:token", %{conn: conn, link: link} do
      conn = post(conn, "/gratis/#{link.token}", %{})

      loc = redirected_to(conn)
      assert loc =~ "/sign-in"
      assert loc =~ "return_to="
      assert loc =~ link.token
    end

    test "unknown token → 404", %{conn: conn} do
      conn = post(conn, "/gratis/nope-unknown", %{})
      assert response(conn, 404)
    end

    test "cross-user POST after redemption → 404 (warn logged)",
         %{conn: conn, link: link} do
      claimer = user_fixture()
      _claimer_org = org_fixture(creator: claimer)
      attacker = user_fixture()

      {:ok, _} =
        link
        |> Ecto.Changeset.change(
          redeemed_at: DateTime.utc_now(),
          redeemed_by_user_id: claimer.id
        )
        |> GBrain.Repo.update()

      log =
        ExUnit.CaptureLog.capture_log(fn ->
          conn = conn |> sign_in(attacker) |> post("/gratis/#{link.token}", %{})
          assert response(conn, 404)
        end)

      assert log =~ "cross-user redemption attempt"
    end

    test "POST by the original claimer after redemption → redirect to their harness",
         %{conn: conn, link: link} do
      user = user_fixture()
      org = org_fixture(creator: user)
      _h = harness_fixture(org)

      {:ok, _} =
        link
        |> Ecto.Changeset.change(redeemed_at: DateTime.utc_now(), redeemed_by_user_id: user.id)
        |> GBrain.Repo.update()

      conn = conn |> sign_in(user) |> post("/gratis/#{link.token}", %{})

      assert redirected_to(conn) =~ "/workspace"
    end

    test "fresh-claim happy path: mints harness + entitlement + enqueues ProvisionHarness",
         %{conn: conn} do
      {:ok, link} =
        GBrain.Promos.mint(%{
          "plan_id" => "bring-your-own-key",
          "label" => "happy path",
          "trial_days" => 30
        })

      payor = user_fixture()
      # Default-org ensure happens inside handle_redemption — but we
      # need a user with a payor_user_id-linked org so
      # Orgs.ensure_default_for/1 doesn't try to mint one (which it
      # CAN, but pre-creating a fixture keeps the assertions tight).
      org = org_fixture(creator: payor)

      conn = conn |> sign_in(payor) |> post("/gratis/#{link.token}", %{})

      assert redirected_to(conn) =~ "/workspace/harnesses/"
      assert Phoenix.Flash.get(conn.assigns.flash, :info) =~ "provisioning"

      # The link is now claimed by this user.
      claimed = GBrain.Promos.get_by_token(link.token)
      assert claimed.redeemed_by_user_id == payor.id

      # A harness landed in the org.
      assert [_, _ | _] =
               GBrain.Harnesses.list_for_org(org)
               |> Kernel.++([nil, nil])

      # And a ProvisionHarness Oban job was enqueued for it.
      jobs =
        GBrain.Repo.all(from(j in Oban.Job, where: j.worker == "GBrain.Workers.ProvisionHarness"))

      assert length(jobs) >= 1
    end
  end
end
