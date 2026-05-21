defmodule GBrainWeb.Marketing.HomeControllerTest do
  use GBrainWeb.ConnCase, async: false

  import GBrain.TestHelpers

  defp session_as(conn, user) do
    Phoenix.ConnTest.init_test_session(conn, %{user_id: user.id})
  end

  test "anonymous visitor sees the marketing home", %{conn: conn} do
    html = conn |> get(~p"/") |> html_response(200)
    assert html =~ "A team brain"
  end

  test "signed-in visitor redirects to /workspace", %{conn: conn} do
    user = user_fixture()
    conn = conn |> session_as(user) |> get(~p"/")
    assert redirected_to(conn) == "/workspace"
  end

  describe "/ with the :waitlist gate active" do
    setup do
      prior = Application.get_env(:gbrain, :gates, [])
      Application.put_env(:gbrain, :gates, [:waitlist])
      on_exit(fn -> Application.put_env(:gbrain, :gates, prior) end)
      :ok
    end

    test "anonymous → renders the bare waitlist landing", %{conn: conn} do
      conn = get(conn, ~p"/")
      body = html_response(conn, 200)
      assert is_binary(body)
    end

    test "signed-in (not approved) → /waitlist/status", %{conn: conn} do
      user = user_fixture()
      conn = conn |> session_as(user) |> get(~p"/")
      assert redirected_to(conn) == "/waitlist/status"
    end
  end

  describe "GET /home" do
    test "anonymous + no gate → redirects to /", %{conn: conn} do
      conn = get(conn, ~p"/home")
      assert redirected_to(conn) == "/"
    end

    test "signed-in + no gate → renders the marketing landing", %{conn: conn} do
      user = user_fixture()
      conn = conn |> session_as(user) |> get(~p"/home")
      assert html_response(conn, 200)
    end
  end
end
