defmodule GBrainWeb.Marketing.HomeControllerChameleonTest do
  use GBrainWeb.ConnCase, async: false

  alias GBrain.{Accounts, Waitlist}

  setup do
    prior = Application.get_env(:gbrain, :gates)
    on_exit(fn -> restore(prior) end)
    :ok
  end

  defp restore(nil), do: Application.delete_env(:gbrain, :gates)
  defp restore(prior), do: Application.put_env(:gbrain, :gates, prior)

  defp activate_waitlist do
    Application.put_env(:gbrain, :gates, [:waitlist])
  end

  defp deactivate_waitlist do
    Application.put_env(:gbrain, :gates, [])
  end

  defp signed_in(conn, user) do
    conn
    |> Phoenix.ConnTest.init_test_session(%{})
    |> Plug.Conn.put_session(:user_id, user.id)
  end

  defp user_fixture do
    email = "u-#{System.unique_integer([:positive])}@example.com"
    Accounts.find_or_create_user_by_email!(email)
  end

  describe "GET / with the waitlist gate active" do
    test "anonymous visitor sees the bare waitlist landing with inline sign-in", %{conn: conn} do
      activate_waitlist()
      response = get(conn, "/")
      body = html_response(response, 200)
      # Inline sign-in options are right on the landing — no extra click through /sign-in.
      assert body =~ "Continue with Google"
      assert body =~ ~s(action="/auth/email")
      assert body =~ "Email me a sign-in link"
      # The bare landing must NOT leak full marketing detail
      refute body =~ "What you get"
    end

    test "signed-in unapproved user is bounced to /waitlist/status", %{conn: conn} do
      activate_waitlist()
      user = user_fixture()
      {:ok, _} = Waitlist.create_entry(user, source: :post_signin)

      conn = conn |> signed_in(user) |> get("/")
      assert redirected_to(conn) == "/waitlist/status"
    end

    test "signed-in approved user is sent to /workspace", %{conn: conn} do
      activate_waitlist()
      user = user_fixture()
      admin = user_fixture()
      {:ok, entry} = Waitlist.create_entry(user, source: :post_signin)
      {:ok, _} = Waitlist.approve(entry, by: admin)

      conn = conn |> signed_in(user) |> get("/")
      assert redirected_to(conn) == "/workspace"
    end
  end

  describe "GET / with the waitlist gate inactive" do
    test "anonymous visitor sees the full marketing landing", %{conn: conn} do
      deactivate_waitlist()
      response = get(conn, "/")
      body = html_response(response, 200)
      # Full marketing landing copy
      assert body =~ "A field guide to what your brain"
      # The waitlist-landing inline form must NOT appear when the gate is off.
      refute body =~ "Email me a sign-in link"
    end
  end

  describe "GET /home with the waitlist gate active" do
    test "anonymous visitor is bounced to / (no back-door past the bare landing)",
         %{conn: conn} do
      activate_waitlist()
      conn = get(conn, "/home")
      assert redirected_to(conn) == "/"
    end

    test "signed-in unapproved user is bounced to /waitlist/status", %{conn: conn} do
      activate_waitlist()
      user = user_fixture()
      {:ok, _} = Waitlist.create_entry(user, source: :post_signin)

      conn = conn |> signed_in(user) |> get("/home")
      assert redirected_to(conn) == "/waitlist/status"
    end

    test "signed-in approved user sees the full marketing landing (NOT redirected to /workspace)",
         %{conn: conn} do
      activate_waitlist()
      user = user_fixture()
      admin = user_fixture()
      {:ok, entry} = Waitlist.create_entry(user, source: :post_signin)
      {:ok, _} = Waitlist.approve(entry, by: admin)

      response = conn |> signed_in(user) |> get("/home")
      body = html_response(response, 200)
      assert body =~ "A field guide to what your brain"
      refute body =~ "Email me a sign-in link"
    end
  end
end
