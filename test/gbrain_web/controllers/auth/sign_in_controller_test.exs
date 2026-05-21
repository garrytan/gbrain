defmodule GBrainWeb.Auth.SignInControllerTest do
  @moduledoc """
  /sign-in: anonymous → render; signed in → bounce home (or to a
  safe return_to). Open-redirect protection happens in
  sanitize_return_to/1 — pin the rejection of dangerous shapes.
  """

  use GBrainWeb.ConnCase, async: true

  import GBrain.TestHelpers

  defp sign_in(conn, %{id: user_id}) do
    conn
    |> Plug.Test.init_test_session(%{})
    |> Plug.Conn.put_session(:user_id, user_id)
  end

  describe "GET /sign-in" do
    test "anonymous → renders the sign-in form (200)", %{conn: conn} do
      conn = get(conn, "/sign-in")
      assert html_response(conn, 200)
    end

    test "signed in, no return_to → redirect to /", %{conn: conn} do
      user = user_fixture()
      conn = conn |> sign_in(user) |> get("/sign-in")
      assert redirected_to(conn) == "/"
    end

    test "signed in + safe return_to → redirect there", %{conn: conn} do
      user = user_fixture()
      conn = conn |> sign_in(user) |> get("/sign-in?return_to=/workspace")
      assert redirected_to(conn) == "/workspace"
    end

    test "signed in + protocol-relative return_to → ignored (open-redirect guard)",
         %{conn: conn} do
      user = user_fixture()
      conn = conn |> sign_in(user) |> get("/sign-in?return_to=//evil.example.com")
      assert redirected_to(conn) == "/"
    end

    test "signed in + return_to with `:` → ignored (defends against `javascript:` etc.)",
         %{conn: conn} do
      user = user_fixture()
      conn = conn |> sign_in(user) |> get("/sign-in?return_to=/x:y")
      assert redirected_to(conn) == "/"
    end

    test "signed in + return_to not starting with / → ignored", %{conn: conn} do
      user = user_fixture()
      conn = conn |> sign_in(user) |> get("/sign-in?return_to=https://evil.com")
      assert redirected_to(conn) == "/"
    end
  end
end
