defmodule GBrainWeb.Marketing.HomeControllerTest do
  use GBrainWeb.ConnCase, async: true

  import GBrain.TestHelpers

  defp session_as(conn, user) do
    Phoenix.ConnTest.init_test_session(conn, %{user_id: user.id})
  end

  test "anonymous visitor sees the marketing home", %{conn: conn} do
    html = conn |> get(~p"/") |> html_response(200)
    assert html =~ "shared harness"
  end

  test "signed-in visitor redirects to /workspace", %{conn: conn} do
    user = user_fixture()
    conn = conn |> session_as(user) |> get(~p"/")
    assert redirected_to(conn) == "/workspace"
  end
end
