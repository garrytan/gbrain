defmodule GBrainWeb.Workspace.HarnessSetupKeyLiveTest do
  use GBrainWeb.ConnCase, async: true

  import Phoenix.LiveViewTest
  import GBrain.TestHelpers

  # Covers the wizard's mount + form-validation branches that DON'T
  # require HTTP. The redirect-on-valid-save branch hits the real
  # provider's /v1/models via Req — covered separately by
  # `customers_test.exs` (which uses the `:validator` opt) and by
  # `customer-key_gate_mount_test.exs` (which seeds a key directly through
  # the same code path).

  defp session_as(conn, user) do
    Phoenix.ConnTest.init_test_session(conn, %{user_id: user.id})
  end

  describe "mount" do
    test "anonymous visitor is bounced to the marketing root", %{conn: conn} do
      user = user_fixture()
      org = org_fixture(creator: user)
      harness = harness_fixture(org)

      # No session = current_user is nil. Mount's cond/else clause
      # redirects with a flash; assert the redirect target only since
      # flash leakage between tests is a pain.
      assert {:error, {:redirect, %{to: "/"}}} =
               live(conn, ~p"/workspace/harnesses/#{harness.id}/setup-key")
    end

    test "unknown harness_id redirects to workspace root", %{conn: conn} do
      user = user_fixture()

      assert {:error, {:redirect, %{to: "/workspace"}}} =
               live(session_as(conn, user), ~p"/workspace/harnesses/999999/setup-key")
    end

    test "renders the wizard for a signed-in user with a real harness", %{conn: conn} do
      user = user_fixture(email: "brad@example.test")
      org = org_fixture(creator: user)
      harness = harness_fixture(org, name: "Brad's brain")

      {:ok, _view, html} =
        live(session_as(conn, user), ~p"/workspace/harnesses/#{harness.id}/setup-key")

      # Eyebrow + title from page_header
      assert html =~ "Activate"
      assert html =~ "Add your API key"
      # Brain name appears in the subtitle
      assert html =~ "Brad&#39;s brain"
      # Both providers selectable
      assert html =~ ~s(value="anthropic")
      assert html =~ ~s(value="openai")
      # Account-page link is the documented escape hatch for replacing
      # the key later. If this disappears, the wizard becomes a black
      # hole — pin it.
      assert html =~ "/workspace/account#api-key"
      # Signed-in identity is on the page so the user knows whose key
      # they're entering.
      assert html =~ "brad@example.test"
    end
  end

  describe "save-inference-key form validation" do
    test "empty key shows inline error and stays on the wizard", %{conn: conn} do
      user = user_fixture()
      org = org_fixture(creator: user)
      harness = harness_fixture(org)

      {:ok, view, _html} =
        live(session_as(conn, user), ~p"/workspace/harnesses/#{harness.id}/setup-key")

      html =
        view
        |> form("form", inference: %{provider: "anthropic", key: ""})
        |> render_submit()

      assert html =~ "Paste a key to continue."
    end

    test "whitespace-only key is treated as empty", %{conn: conn} do
      user = user_fixture()
      org = org_fixture(creator: user)
      harness = harness_fixture(org)

      {:ok, view, _html} =
        live(session_as(conn, user), ~p"/workspace/harnesses/#{harness.id}/setup-key")

      html =
        view
        |> form("form", inference: %{provider: "anthropic", key: "   "})
        |> render_submit()

      assert html =~ "Paste a key to continue."
    end

    test "phx-change clears a previous inline error", %{conn: conn} do
      user = user_fixture()
      org = org_fixture(creator: user)
      harness = harness_fixture(org)

      {:ok, view, _html} =
        live(session_as(conn, user), ~p"/workspace/harnesses/#{harness.id}/setup-key")

      # First, trigger an error.
      err_html =
        view
        |> form("form", inference: %{provider: "anthropic", key: ""})
        |> render_submit()

      assert err_html =~ "Paste a key to continue."

      # Now phx-change fires from typing — error should clear.
      changed_html =
        view
        |> form("form", inference: %{provider: "anthropic", key: "s"})
        |> render_change()

      refute changed_html =~ "Paste a key to continue."
    end
  end
end
