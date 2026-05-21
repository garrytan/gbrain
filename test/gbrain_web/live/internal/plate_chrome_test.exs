defmodule GBrainWeb.Internal.PlateChromeTest do
  @moduledoc """
  Chrome smoke for the brand-plates surfaces under
  /branding/plates/* (workshop + gallery). The OvertonOnly gate is
  disabled in test (`:overton_gate_open?, true` in config/test.exs)
  so any signed-in user can mount; the gate behavior itself is
  covered in `OvertonOnly` predicate tests.

  PlateLive / PlateConfirmationLive need a real press-plate slug
  (which lives in object storage, not the DB) and aren't pinned
  here — chrome smoke for the two no-param surfaces catches the
  bulk of the 0%-coverage at the router/template seam.
  """
  use GBrainWeb.ConnCase, async: false

  import Phoenix.LiveViewTest
  import GBrain.TestHelpers

  setup do
    # The Plate LVs call PlateStore.list_plates which raises if
    # :tigris config is empty. Set a bogus value so the request goes
    # through to the HTTP layer, fails to dial, and returns
    # {:error, :transport_error} — which the LV catches and renders
    # with an empty history. Lets us test the chrome without
    # standing up a real S3 backend.
    prior = Application.get_env(:gbrain, :tigris)

    Application.put_env(:gbrain, :tigris,
      access_key_id: "stub",
      secret_access_key: "stub",
      bucket: "stub-bucket",
      endpoint_url: "http://127.0.0.1:1",
      region: "auto"
    )

    on_exit(fn ->
      if prior do
        Application.put_env(:gbrain, :tigris, prior)
      else
        Application.delete_env(:gbrain, :tigris)
      end
    end)

    :ok
  end

  defp signed_in(conn, user) do
    conn
    |> Phoenix.ConnTest.init_test_session(%{})
    |> Plug.Conn.put_session(:user_id, user.id)
  end

  describe "PlatesWorkshopLive" do
    test "signed-in user renders the workshop chrome", %{conn: conn} do
      conn = signed_in(conn, user_fixture())

      {:ok, _view, html} = live(conn, "/branding/plates/new")
      assert html =~ "Brand workshop"
    end
  end

  describe "PlatesGalleryLive" do
    test "signed-in user renders the gallery chrome", %{conn: conn} do
      conn = signed_in(conn, user_fixture())

      {:ok, _view, html} = live(conn, "/branding/plates")
      assert html =~ "Press plates"
    end
  end
end
