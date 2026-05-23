defmodule GBrainWeb.Workspace.AccountApiKeyLiveTest do
  use GBrainWeb.ConnCase, async: true

  import Phoenix.LiveViewTest
  import GBrain.TestHelpers

  alias GBrain.Accounts
  alias GBrain.Customers
  alias GBrain.Inference.Anthropic.Key, as: AKey
  alias GBrain.Inference.Anthropic.Keys, as: AnthropicKeys
  alias GBrain.Inference.OpenAI.Key, as: OKey
  alias GBrain.Inference.OpenAI.Keys, as: OpenAIKeys
  alias GBrain.Repo

  @tokens %{access_token: "t", refresh_token: "r", expires_in: 3600}

  defp profile(sub, email),
    do: %{sub: sub, email: email, email_verified: true, name: "Test", picture: nil}

  describe "BYOK upstream-error banner" do
    setup %{conn: conn} do
      {:ok, user} =
        Accounts.sign_in_with_oauth(:google, profile("byok-user", "byok@example.com"), @tokens)

      # The API key surface used to be gated on `has_billing?`. Even
      # though the gating moved off the visible UI, keep a Customer
      # row in the fixtures so we're testing the same path real
      # paying-customer flows hit.
      {:ok, _customer} = Customers.ensure_for_user(user, "cus_test_byok")

      org = org_fixture(creator: user)

      {:ok, key} =
        AnthropicKeys.set_customer_key(user, "sk-ant-fixture-test-AAAA",
          validator: fn _ -> :ok end
        )

      conn = sign_in(conn, user)
      %{conn: conn, user: user, org: org, key: key}
    end

    test "no banner when the key has never errored", %{conn: conn} do
      {:ok, _view, html} = live(conn, ~p"/workspace/account/api-key")

      refute html =~ "returned an error"
      refute html =~ "Open Anthropic console"
    end

    test "banner shows when last_upstream_error_at is stamped", %{conn: conn, key: key} do
      key
      |> Ecto.Changeset.change(
        last_upstream_error_at: DateTime.utc_now() |> DateTime.add(-3 * 60, :second),
        last_upstream_error_msg: "Your credit balance is too low to access the Anthropic API."
      )
      |> Repo.update!()

      {:ok, _view, html} = live(conn, ~p"/workspace/account/api-key")

      assert html =~ "Anthropic returned an error"
      assert html =~ "Your credit balance is too low"
      assert html =~ "Open Anthropic console"
      assert html =~ "console.anthropic.com"
      # relative-time formatter — 3 minutes back ⇒ "3m ago"
      assert html =~ "3m ago"
    end

    test "banner stays hidden once the stamp is cleared", %{conn: conn, key: key} do
      key
      |> Ecto.Changeset.change(
        last_upstream_error_at: DateTime.utc_now(),
        last_upstream_error_msg: "transient"
      )
      |> Repo.update!()

      Repo.update_all(AKey, set: [last_upstream_error_at: nil, last_upstream_error_msg: nil])

      {:ok, _view, html} = live(conn, ~p"/workspace/account/api-key")

      refute html =~ "returned an error"
    end
  end

  describe "save (empty key)" do
    setup %{conn: conn} do
      {:ok, user} =
        Accounts.sign_in_with_oauth(:google, profile("empty-key", "empty@example.com"), @tokens)

      {:ok, _customer} = Customers.ensure_for_user(user, "cus_test_empty_key")
      _org = org_fixture(creator: user)

      conn = sign_in(conn, user)
      %{conn: conn, user: user}
    end

    test "submitting a blank key surfaces the 'Paste a key' inline error", %{
      conn: conn,
      user: user
    } do
      {:ok, lv, _} = live(conn, ~p"/workspace/account/api-key")

      html =
        lv
        |> form("form[phx-submit=save-inference-key]",
          inference: %{provider: "anthropic", key: "   "}
        )
        |> render_submit()

      assert html =~ "Paste a key to save."
      # No key landed in the DB.
      assert AnthropicKeys.list_active_for_user(user) == []
    end
  end

  describe "clear" do
    setup %{conn: conn} do
      {:ok, user} =
        Accounts.sign_in_with_oauth(:google, profile("clear-user", "clear@example.com"), @tokens)

      {:ok, _customer} = Customers.ensure_for_user(user, "cus_test_clear")
      _org = org_fixture(creator: user)

      conn = sign_in(conn, user)
      %{conn: conn, user: user}
    end

    test "clear-inference-key soft-deletes an active Anthropic key and hides the active block", %{
      conn: conn,
      user: user
    } do
      {:ok, key} =
        AnthropicKeys.set_customer_key(user, "sk-ant-clear-test-ZZZZ", validator: fn _ -> :ok end)

      {:ok, lv, html} = live(conn, ~p"/workspace/account/api-key")

      # Active block + Remove button visible before the click.
      assert html =~ "Anthropic"
      assert html =~ "…ZZZZ"
      assert html =~ "phx-click=\"clear-inference-key\""

      html =
        lv
        |> element("button[phx-click=clear-inference-key]")
        |> render_click()

      # Flash + UI cleared.
      assert html =~ "API key removed."
      refute html =~ "…ZZZZ"
      refute html =~ "phx-click=\"clear-inference-key\""

      # Soft-deleted in the DB.
      assert Repo.get!(AKey, key.id).deleted_at != nil
      assert AnthropicKeys.list_active_for_user(user) == []
    end

    test "clear-inference-key is a no-op when no key is active (defensive {nil, _} branch)", %{
      conn: conn
    } do
      # No active key on this user. The Remove button is gated on
      # `@inference_provider` so it doesn't actually render — but a
      # stale tab could still push the event. Use render_hook to
      # model that.
      {:ok, lv, html} = live(conn, ~p"/workspace/account/api-key")
      refute html =~ "phx-click=\"clear-inference-key\""

      # Push the event directly. The handler bails on {nil, _} and
      # returns the socket unchanged — no flash, no crash.
      html = render_hook(lv, "clear-inference-key", %{})

      refute html =~ "API key removed."
    end

    test "clear-inference-key removes an active OpenAI key (exercises :openai branch)", %{
      conn: conn,
      user: user
    } do
      {:ok, key} =
        OpenAIKeys.set_customer_key(user, "sk-proj-clear-test-WWWW", validator: fn _ -> :ok end)

      {:ok, lv, html} = live(conn, ~p"/workspace/account/api-key")

      # provider_label("openai") + console URL branches render here.
      assert html =~ "OpenAI"
      assert html =~ "…WWWW"

      html =
        lv
        |> element("button[phx-click=clear-inference-key]")
        |> render_click()

      assert html =~ "API key removed."
      assert Repo.get!(OKey, key.id).deleted_at != nil
      assert OpenAIKeys.list_active_for_user(user) == []
    end
  end

  describe "upstream-error banner — provider + time formatting" do
    setup %{conn: conn} do
      {:ok, user} =
        Accounts.sign_in_with_oauth(:google, profile("fmt-user", "fmt@example.com"), @tokens)

      {:ok, _customer} = Customers.ensure_for_user(user, "cus_test_fmt")
      _org = org_fixture(creator: user)
      conn = sign_in(conn, user)
      %{conn: conn, user: user}
    end

    test "OpenAI key with a recent error shows 'just now' and the OpenAI console link", %{
      conn: conn,
      user: user
    } do
      {:ok, key} =
        OpenAIKeys.set_customer_key(user, "sk-proj-fmt-test-YYYY", validator: fn _ -> :ok end)

      # `<60s ago` → "just now" branch of format_relative_time.
      key
      |> Ecto.Changeset.change(
        last_upstream_error_at: DateTime.utc_now() |> DateTime.add(-10, :second),
        last_upstream_error_msg: "rate limit"
      )
      |> Repo.update!()

      {:ok, _view, html} = live(conn, ~p"/workspace/account/api-key")

      assert html =~ "OpenAI returned an error"
      assert html =~ "just now"
      assert html =~ "platform.openai.com"
    end

    test "an hour-old error renders the 'Nh ago' bucket", %{conn: conn, user: user} do
      {:ok, key} =
        AnthropicKeys.set_customer_key(user, "sk-ant-hourly-FFFF", validator: fn _ -> :ok end)

      key
      |> Ecto.Changeset.change(
        last_upstream_error_at: DateTime.utc_now() |> DateTime.add(-2 * 3600, :second),
        last_upstream_error_msg: "service unavailable"
      )
      |> Repo.update!()

      {:ok, _view, html} = live(conn, ~p"/workspace/account/api-key")

      assert html =~ "2h ago"
    end

    test "a multi-day-old error renders the 'Nd ago' bucket", %{conn: conn, user: user} do
      {:ok, key} =
        AnthropicKeys.set_customer_key(user, "sk-ant-daily-GGGG", validator: fn _ -> :ok end)

      key
      |> Ecto.Changeset.change(
        last_upstream_error_at: DateTime.utc_now() |> DateTime.add(-3 * 86_400, :second),
        last_upstream_error_msg: "quota"
      )
      |> Repo.update!()

      {:ok, _view, html} = live(conn, ~p"/workspace/account/api-key")

      assert html =~ "3d ago"
    end

    test "an ancient error falls through to the ISO date branch", %{conn: conn, user: user} do
      {:ok, key} =
        AnthropicKeys.set_customer_key(user, "sk-ant-ancient-HHHH", validator: fn _ -> :ok end)

      ancient = DateTime.utc_now() |> DateTime.add(-30 * 86_400, :second)

      key
      |> Ecto.Changeset.change(
        last_upstream_error_at: ancient,
        last_upstream_error_msg: "deprecated"
      )
      |> Repo.update!()

      {:ok, _view, html} = live(conn, ~p"/workspace/account/api-key")

      assert html =~ Calendar.strftime(ancient, "%Y-%m-%d")
    end
  end
end
