defmodule GStackWeb.HomeControllerTest do
  use GStackWeb.ConnCase, async: true

  import GStack.TestHelpers

  alias GStackWeb.Plugs.CurrentTenant

  test "renders the hero headline and value prop", %{conn: conn} do
    conn = get(conn, ~p"/")
    html = html_response(conn, 200)

    assert html =~ "shared brain"
    assert html =~ "for your whole team"
  end

  test "landing page shows three distinct capabilities, not just standing jobs", %{conn: conn} do
    # Guard against the page regressing to "this is just a scheduled
    # report tool." The hero should signal that the brain reads
    # documents, drafts briefs, AND watches sources — three modes of
    # value, not one.
    html = conn |> get(~p"/") |> html_response(200)

    assert html =~ "Reads the documents"
    assert html =~ "Drafts the briefs"
    assert html =~ "Watches the sources"
  end

  test "lists abilities with titles and taglines", %{conn: conn} do
    conn = get(conn, ~p"/")
    html = html_response(conn, 200)

    # The Rules Committee ability is the hero scenario; government meeting
    # watch and real estate alerts are the named V1 use cases. If the team
    # lineup changes, this is the test to update alongside it.
    assert html =~ "Rules Committee"
    assert html =~ "parcels you"
    assert html =~ "committee agenda"
  end

  test "each ability links to its own page", %{conn: conn} do
    conn = get(conn, ~p"/")
    html = html_response(conn, 200)
    assert html =~ ~s(href="/abilities/rules-committee-digest")
    assert html =~ ~s(href="/abilities/real-estate-alerts")
  end

  test "logged-in user sees 'Your brain' link instead of start from scratch", %{conn: conn} do
    tenant = tenant_fixture(%{slug: "has-brain"})

    html =
      conn
      |> Plug.Test.init_test_session(%{})
      |> CurrentTenant.put_current_tenant(tenant)
      |> get(~p"/")
      |> html_response(200)

    assert html =~ "Your brain"
    assert html =~ ~s(href="/brain")
  end

  test "signed-out users see a 'Sign in' button", %{conn: conn} do
    html = conn |> get(~p"/") |> html_response(200)
    assert html =~ "Sign in"
    assert html =~ ~s(href="/auth/google")
    refute html =~ "Account"
  end

  test "signed-in users see 'Account' + 'Sign out' instead of 'Sign in'", %{conn: conn} do
    {:ok, user} =
      GStack.Accounts.sign_in_with_oauth(
        :google,
        %{sub: "home-test", email: "home@example.com", name: "H", picture: nil},
        %{access_token: "t", refresh_token: "r", expires_in: 60}
      )

    html =
      conn
      |> Plug.Test.init_test_session(%{"user_id" => user.id})
      |> get(~p"/")
      |> html_response(200)

    assert html =~ "Account"
    assert html =~ ~s(href="/account")
    assert html =~ "Sign out"
    refute html =~ ">Sign in<"
  end

  test "footer links to the privacy page", %{conn: conn} do
    html = conn |> get(~p"/") |> html_response(200)
    assert html =~ ~s(href="/privacy")
    assert html =~ "How we handle your data"
  end

  test "does not leak technical vocabulary to the landing page", %{conn: conn} do
    conn = get(conn, ~p"/")
    lower = html_response(conn, 200) |> String.downcase()

    for word <- ~w(provisioning machine_id reflex mcp adapter) do
      refute String.contains?(lower, word),
             "landing page leaked technical word: #{word}"
    end
  end

  test "logged-in user can still view the homepage (no redirect)", %{conn: conn} do
    tenant = tenant_fixture(%{slug: "already-here"})

    conn =
      conn
      |> Plug.Test.init_test_session(%{})
      |> CurrentTenant.put_current_tenant(tenant)
      |> get(~p"/")

    html = html_response(conn, 200)
    assert html =~ "shared brain"
  end

  describe "signed-in users with tenants" do
    setup do
      {:ok, user} =
        GStack.Accounts.sign_in_with_oauth(
          :google,
          %{
            sub: "owner-#{System.unique_integer([:positive])}",
            email: "o@example.com",
            name: "O",
            picture: nil
          },
          %{access_token: "t", refresh_token: "r", expires_in: 60}
        )

      %{user: user}
    end

    test "with one tenant: redirects straight to that brain", %{conn: conn, user: user} do
      tenant = tenant_fixture(%{slug: "solo-brain", user_id: user.id})

      conn =
        conn
        |> Plug.Test.init_test_session(%{"user_id" => user.id})
        |> get(~p"/")

      assert redirected_to(conn) == ~p"/brain/#{tenant.slug}"
    end

    test "with multiple tenants: renders a picker with a link to each", %{conn: conn, user: user} do
      a = tenant_fixture(%{slug: "brain-a", user_id: user.id})
      b = tenant_fixture(%{slug: "brain-b", user_id: user.id})

      html =
        conn
        |> Plug.Test.init_test_session(%{"user_id" => user.id})
        |> get(~p"/")
        |> html_response(200)

      assert html =~ ~s(href="/brain/#{a.slug}")
      assert html =~ ~s(href="/brain/#{b.slug}")
      refute html =~ "Know what city hall decided"
    end

    test "picker heading resolves ability id to its human title", %{conn: conn, user: user} do
      tenant_fixture(%{slug: "has-ability", user_id: user.id, ability: "people-notes"})
      tenant_fixture(%{slug: "no-ability", user_id: user.id})

      html =
        conn
        |> Plug.Test.init_test_session(%{"user_id" => user.id})
        |> get(~p"/")
        |> html_response(200)

      assert html =~ "Keep notes on everyone you talk to"
      assert html =~ "Your brain"
      refute html =~ ">people-notes<"
    end

    test "with zero tenants: still sees the marketing page", %{conn: conn, user: user} do
      html =
        conn
        |> Plug.Test.init_test_session(%{"user_id" => user.id})
        |> get(~p"/")
        |> html_response(200)

      assert html =~ "shared brain"
    end
  end
end
