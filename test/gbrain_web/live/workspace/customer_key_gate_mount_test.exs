defmodule GBrainWeb.Workspace.CustomerKeyGateMountTest do
  use GBrainWeb.ConnCase, async: true

  import Phoenix.LiveViewTest
  import GBrain.TestHelpers

  alias GBrain.Repo
  alias GBrain.Harnesses.Entitlement
  alias GBrain.Inference

  # Security-critical boundary: a customer-key brain without a key on file must
  # never reach the chat LiveView. If this regresses the user lands in
  # `/workspace/harnesses/:id/chats`, the agent inside the container
  # makes Anthropic calls with no upstream key resolved, and the proxy
  # 401-storms while logging credential errors. Test the hard gate
  # directly.

  defp session_as(conn, user) do
    Phoenix.ConnTest.init_test_session(conn, %{user_id: user.id})
  end

  defp entitle_to_customer_key!(harness) do
    %{harness_id: harness.id, plan_id: "bring-your-own-key"}
    |> Entitlement.changeset()
    |> Repo.insert!()
  end

  defp set_customer_key_key!(user, provider, key) do
    {:ok, _} = Inference.Keys.set_customer_key(user, provider, key, validator: fn _, _ -> :ok end)
    :ok
  end

  describe "enforce_customer_key_gate" do
    test "customer-key harness with no key on file redirects to setup-key wizard", %{conn: conn} do
      user = user_fixture()
      org = org_fixture(creator: user)
      harness = harness_fixture(org)
      entitle_to_customer_key!(harness)

      # Mount the chat route and follow the redirect — the gate halts
      # the LiveView with push_navigate. assert_redirect / follow_redirect
      # both observe the navigation.
      assert {:error, {:live_redirect, %{to: to}}} =
               live(session_as(conn, user), ~p"/workspace/harnesses/#{harness.id}/chats")

      assert to == "/workspace/harnesses/#{harness.id}/setup-key"
    end

    test "customer-key harness WITH key on file passes through to chat", %{conn: conn} do
      user = user_fixture()
      org = org_fixture(creator: user)
      harness = harness_fixture(org)
      entitle_to_customer_key!(harness)
      set_customer_key_key!(user, "anthropic", "sk-ant-test-1234")

      {:ok, _view, html} =
        live(session_as(conn, user), ~p"/workspace/harnesses/#{harness.id}/chats")

      # Reached chat — not the wizard. The wizard's eyebrow copy is the
      # cheapest tell; if it ever appears in this rendering, the gate
      # didn't pass.
      refute html =~ "Add your API key"
    end

    test "platform-key (platform-key) harness passes through with no key on file", %{conn: conn} do
      # No entitlement → plan_for falls back to "explorer" (platform
      # key). The gate predicate should short-circuit to false.
      user = user_fixture()
      org = org_fixture(creator: user)
      harness = harness_fixture(org)

      {:ok, _view, html} =
        live(session_as(conn, user), ~p"/workspace/harnesses/#{harness.id}/chats")

      refute html =~ "Add your API key"
    end

    test "setup-key route itself doesn't loop on its own redirect", %{conn: conn} do
      # Without the `socket.view == @setup_key_view` carve-out, a customer-key
      # user with no key would land on /setup-key, the gate would fire
      # again, and push_navigate would loop forever. This pins the
      # carve-out.
      user = user_fixture()
      org = org_fixture(creator: user)
      harness = harness_fixture(org)
      entitle_to_customer_key!(harness)

      {:ok, _view, html} =
        live(session_as(conn, user), ~p"/workspace/harnesses/#{harness.id}/setup-key")

      # The wizard rendered. The "Add your API key" copy is unique to
      # the wizard's page_header.
      assert html =~ "Add your API key"
    end
  end
end
