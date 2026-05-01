defmodule GBrainWeb.Workspace.JoinControllerTest do
  use GBrainWeb.ConnCase, async: true

  alias GBrain.Orgs
  import GBrain.TestHelpers

  defp invited_org_fixture do
    org = org_fixture()
    payor = GBrain.Repo.get!(GBrain.Accounts.User, org.payor_user_id)
    {:ok, link} = Orgs.create_invite_link(org, payor)
    {org, link.token}
  end

  defp sign_in(conn, user) do
    Plug.Test.init_test_session(conn, %{"user_id" => user.id})
  end

  describe "GET /workspace/join/:token" do
    test "404-style redirect when the token is unknown", %{conn: conn} do
      conn = get(conn, ~p"/workspace/join/no-such-token")
      assert redirected_to(conn) == "/"
      assert Phoenix.Flash.get(conn.assigns.flash, :error) =~ "invalid or has expired"
    end

    test "redirects anonymous users into Google OAuth with return_to", %{conn: conn} do
      {_org, token} = invited_org_fixture()
      conn = get(conn, ~p"/workspace/join/#{token}")

      location = redirected_to(conn)
      assert location =~ "/auth/google"
      assert location =~ "return_to=%2Fworkspace%2Fjoin%2F"
    end

    test "redirects an existing member to the org dashboard", %{conn: conn} do
      {org, token} = invited_org_fixture()
      payor = GBrain.Repo.get!(GBrain.Accounts.User, org.payor_user_id)

      conn = conn |> sign_in(payor) |> get(~p"/workspace/join/#{token}")
      assert redirected_to(conn) == ~p"/workspace/orgs/#{org.id}"
    end

    test "shows the join form to a non-member", %{conn: conn} do
      {org, token} = invited_org_fixture()
      user = user_fixture()

      conn = conn |> sign_in(user) |> get(~p"/workspace/join/#{token}")
      response = html_response(conn, 200)
      assert response =~ "Request to join"
      assert response =~ org.name
    end

    test "shows pending status if the user already requested", %{conn: conn} do
      {org, token} = invited_org_fixture()
      user = user_fixture()
      {:ok, _request} = Orgs.request_join(org, user)

      conn = conn |> sign_in(user) |> get(~p"/workspace/join/#{token}")
      response = html_response(conn, 200)
      assert response =~ "Request pending"
    end
  end

  describe "POST /workspace/join/:token" do
    test "creates a pending join request and shows confirmation flash", %{conn: conn} do
      {org, token} = invited_org_fixture()
      user = user_fixture()

      conn = conn |> sign_in(user) |> post(~p"/workspace/join/#{token}")
      assert redirected_to(conn) == ~p"/workspace/join/#{token}"
      assert Phoenix.Flash.get(conn.assigns.flash, :info) =~ "Request sent"

      assert [request] = Orgs.list_pending_requests(org)
      assert request.user_id == user.id
    end

    test "auto-approves visitors whose email matches the link's auto_approve_domain",
         %{conn: conn} do
      org = org_fixture()
      admin = GBrain.Repo.get!(GBrain.Accounts.User, org.payor_user_id)

      {:ok, link} =
        Orgs.create_invite_link(org, admin, %{
          "auto_approve_domain" => "acme.com"
        })

      user = user_fixture(email: "newhire@acme.com")

      conn = conn |> sign_in(user) |> post(~p"/workspace/join/#{link.token}")

      assert redirected_to(conn) == ~p"/workspace/orgs/#{org.id}"
      assert Phoenix.Flash.get(conn.assigns.flash, :info) =~ "welcome"
      # Auto-approved → membership exists, no pending request.
      assert Orgs.member?(org, user)
      assert Orgs.list_pending_requests(org) == []
    end

    test "domain-matched join is case-insensitive on the email side", %{conn: conn} do
      org = org_fixture()
      admin = GBrain.Repo.get!(GBrain.Accounts.User, org.payor_user_id)

      {:ok, link} =
        Orgs.create_invite_link(org, admin, %{"auto_approve_domain" => "acme.com"})

      user = user_fixture(email: "NewHire@ACME.com")

      conn |> sign_in(user) |> post(~p"/workspace/join/#{link.token}")
      assert Orgs.member?(org, user)
    end

    test "non-matching domain still queues for admin approval", %{conn: conn} do
      org = org_fixture()
      admin = GBrain.Repo.get!(GBrain.Accounts.User, org.payor_user_id)

      {:ok, link} =
        Orgs.create_invite_link(org, admin, %{"auto_approve_domain" => "acme.com"})

      stranger = user_fixture(email: "outsider@example.com")

      conn |> sign_in(stranger) |> post(~p"/workspace/join/#{link.token}")
      refute Orgs.member?(org, stranger)
      assert [_pending] = Orgs.list_pending_requests(org)
    end

    test "is idempotent — re-posting doesn't create a duplicate", %{conn: conn} do
      {org, token} = invited_org_fixture()
      user = user_fixture()

      conn |> sign_in(user) |> post(~p"/workspace/join/#{token}")
      conn |> sign_in(user) |> post(~p"/workspace/join/#{token}")

      assert length(Orgs.list_pending_requests(org)) == 1
    end

    test "rejects an unknown token", %{conn: conn} do
      user = user_fixture()
      conn = conn |> sign_in(user) |> post(~p"/workspace/join/nope")
      assert redirected_to(conn) == "/"
    end

    test "anonymous POST is bounced to OAuth and creates no request row", %{conn: conn} do
      {org, token} = invited_org_fixture()
      conn = post(conn, ~p"/workspace/join/#{token}")

      assert redirected_to(conn) =~ "/auth/google"
      assert Orgs.list_pending_requests(org) == []
    end
  end
end
