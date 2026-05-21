defmodule GBrainWeb.Internal.PlateDetailChromeTest do
  @moduledoc """
  Chrome smoke for the plate-detail + plate-confirmation LVs.
  Both call PlateStore on mount; we stub :tigris with a closed
  port so the HTTP dial fails fast, the store returns
  {:error, :transport_error}, and the LV catches it.

  PlateLive → renders the "not_found" panel
  PlateConfirmationLive → redirects to /branding/plates with flash
  """
  use GBrainWeb.ConnCase, async: false

  import Phoenix.LiveViewTest
  import GBrain.TestHelpers

  setup do
    prior = Application.get_env(:gbrain, :tigris)

    Application.put_env(:gbrain, :tigris,
      access_key_id: "stub",
      secret_access_key: "stub",
      bucket: "stub-bucket",
      endpoint_url: "http://127.0.0.1:1",
      region: "auto"
    )

    on_exit(fn ->
      if prior,
        do: Application.put_env(:gbrain, :tigris, prior),
        else: Application.delete_env(:gbrain, :tigris)
    end)

    :ok
  end

  defp signed_in(conn) do
    user = user_fixture()

    conn
    |> Phoenix.ConnTest.init_test_session(%{})
    |> Plug.Conn.put_session(:user_id, user.id)
  end

  describe "PlateLive (detail)" do
    test "missing plate renders the not_found panel", %{conn: conn} do
      conn = signed_in(conn)

      {:ok, _view, html} =
        live(conn, "/branding/plates/2026-05-20-1200/some-slug")

      # Not-found path renders a small panel + back link to /branding/plates.
      assert html =~ "Plate book"
    end
  end

  describe "PlateConfirmationLive" do
    test "missing plate redirects to /branding/plates with flash", %{conn: conn} do
      conn = signed_in(conn)

      assert {:error, {:redirect, %{to: to, flash: flash}}} =
               live(conn, "/branding/plates/2026-05-20-1200/some-slug/confirmation")

      assert to =~ "/branding/plates"
      assert flash["error"] =~ "No such plate"
    end
  end
end
