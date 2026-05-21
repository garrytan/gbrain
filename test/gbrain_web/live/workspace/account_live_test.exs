defmodule GBrainWeb.Workspace.AccountLiveTest do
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

  describe "GET /account" do
    test "redirects signed-out users to /", %{conn: conn} do
      conn =
        conn
        |> Plug.Test.init_test_session(%{})
        |> get(~p"/workspace/account")

      assert redirected_to(conn) == "/"
    end

    test "lists linked Gmails and shows add-another link", %{conn: conn} do
      {:ok, user} =
        Accounts.sign_in_with_oauth(:google, profile("s1", "one@example.com"), @tokens)

      {:ok, _} =
        Accounts.link_oauth_identity(user, :google, profile("s2", "two@example.com"), @tokens)

      conn = Plug.Test.init_test_session(conn, %{"user_id" => user.id})
      {:ok, _view, html} = live(conn, ~p"/workspace/account")

      assert html =~ "one@example.com"
      assert html =~ "two@example.com"
      assert html =~ "Add Google account"
      assert html =~ "/auth/google?link=true"
    end

    test "Disconnect link points at the confirmation route for non-last identities", %{conn: conn} do
      {:ok, user} =
        Accounts.sign_in_with_oauth(:google, profile("s1", "one@example.com"), @tokens)

      {:ok, second} =
        Accounts.link_oauth_identity(user, :google, profile("s2", "two@example.com"), @tokens)

      conn = Plug.Test.init_test_session(conn, %{"user_id" => user.id})
      {:ok, _view, html} = live(conn, ~p"/workspace/account")

      assert html =~ "/workspace/account/identities/#{second.id}/confirmation"
    end

    test "refuses the Disconnect link when only one identity is left", %{conn: conn} do
      {:ok, user} =
        Accounts.sign_in_with_oauth(:google, profile("s1", "only@example.com"), @tokens)

      conn = Plug.Test.init_test_session(conn, %{"user_id" => user.id})
      {:ok, _view, html} = live(conn, ~p"/workspace/account")

      assert html =~ "Your last identity can"
      # No control rendered at all — the helper paragraph below the
      # list explains why. Faking a disabled span (role=button +
      # aria-disabled) was an accessibility anti-pattern.
      refute html =~ "/workspace/account/identities/"
      refute html =~ "Disconnect"
    end
  end

  describe "BYOK upstream-error banner" do
    setup %{conn: conn} do
      {:ok, user} =
        Accounts.sign_in_with_oauth(:google, profile("byok-user", "byok@example.com"), @tokens)

      # The API key section is gated on `has_billing?`, which requires a
      # Customer row.
      {:ok, _customer} = Customers.ensure_for_user(user, "cus_test_byok")

      org = org_fixture(creator: user)

      {:ok, key} =
        AnthropicKeys.set_customer_key(user, "sk-ant-fixture-test-AAAA",
          validator: fn _ -> :ok end
        )

      conn = Plug.Test.init_test_session(conn, %{"user_id" => user.id})
      %{conn: conn, user: user, org: org, key: key}
    end

    test "no banner when the key has never errored", %{conn: conn} do
      {:ok, _view, html} = live(conn, ~p"/workspace/account")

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

      {:ok, _view, html} = live(conn, ~p"/workspace/account")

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

      {:ok, _view, html} = live(conn, ~p"/workspace/account")

      refute html =~ "returned an error"
    end
  end

  describe "profile form" do
    setup %{conn: conn} do
      {:ok, user} =
        Accounts.sign_in_with_oauth(:google, profile("prof-user", "prof@example.com"), @tokens)

      conn = Plug.Test.init_test_session(conn, %{"user_id" => user.id})
      %{conn: conn, user: user}
    end

    test "validate-profile mirrors the typed name back into the input", %{conn: conn} do
      {:ok, lv, _} = live(conn, ~p"/workspace/account")

      html =
        lv
        |> form("form[phx-change=validate-profile]", profile: %{name: "Different Name"})
        |> render_change()

      assert html =~ "Different Name"
    end

    test "save-profile persists the trimmed name and shows a flash", %{conn: conn, user: user} do
      {:ok, lv, _} = live(conn, ~p"/workspace/account")

      html =
        lv
        |> form("form[phx-submit=save-profile]", profile: %{name: "  New Display Name  "})
        |> render_submit()

      assert html =~ "Saved."
      assert html =~ "New Display Name"
      assert Repo.get!(GBrain.Accounts.User, user.id).name == "New Display Name"
    end

    test "save-profile with a blank name renders the changeset error", %{conn: conn, user: user} do
      original = user.name

      {:ok, lv, _} = live(conn, ~p"/workspace/account")

      html =
        lv
        |> form("form[phx-submit=save-profile]", profile: %{name: ""})
        |> render_submit()

      # Validation failure short-circuits before the put_flash branch.
      refute html =~ "Saved."
      assert html =~ "can&#39;t be blank"
      # The DB row stays untouched.
      assert Repo.get!(GBrain.Accounts.User, user.id).name == original
    end
  end

  describe "API-key save (empty key)" do
    setup %{conn: conn} do
      # `has_billing?` is required for the section to render at all,
      # so we plant a Customer row.
      {:ok, user} =
        Accounts.sign_in_with_oauth(:google, profile("empty-key", "empty@example.com"), @tokens)

      {:ok, _customer} = Customers.ensure_for_user(user, "cus_test_empty_key")
      _org = org_fixture(creator: user)

      conn = Plug.Test.init_test_session(conn, %{"user_id" => user.id})
      %{conn: conn, user: user}
    end

    test "submitting a blank key surfaces the 'Paste a key' inline error", %{
      conn: conn,
      user: user
    } do
      {:ok, lv, _} = live(conn, ~p"/workspace/account")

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

  describe "API-key clear" do
    setup %{conn: conn} do
      {:ok, user} =
        Accounts.sign_in_with_oauth(:google, profile("clear-user", "clear@example.com"), @tokens)

      {:ok, _customer} = Customers.ensure_for_user(user, "cus_test_clear")
      _org = org_fixture(creator: user)

      conn = Plug.Test.init_test_session(conn, %{"user_id" => user.id})
      %{conn: conn, user: user}
    end

    test "clear-inference-key soft-deletes an active Anthropic key and hides the active block", %{
      conn: conn,
      user: user
    } do
      {:ok, key} =
        AnthropicKeys.set_customer_key(user, "sk-ant-clear-test-ZZZZ", validator: fn _ -> :ok end)

      {:ok, lv, html} = live(conn, ~p"/workspace/account")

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
      # Customer + org exist (so the API-key section renders), but no
      # active key. The Remove button is gated on `@inference_provider`
      # so it doesn't actually appear in the DOM — but a stale tab
      # could still push the event. Use render_hook to model that.
      {:ok, lv, html} = live(conn, ~p"/workspace/account")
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

      {:ok, lv, html} = live(conn, ~p"/workspace/account")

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

  describe "API-key upstream-error banner — provider + time formatting" do
    setup %{conn: conn} do
      {:ok, user} =
        Accounts.sign_in_with_oauth(:google, profile("fmt-user", "fmt@example.com"), @tokens)

      {:ok, _customer} = Customers.ensure_for_user(user, "cus_test_fmt")
      _org = org_fixture(creator: user)
      conn = Plug.Test.init_test_session(conn, %{"user_id" => user.id})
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

      {:ok, _view, html} = live(conn, ~p"/workspace/account")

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

      {:ok, _view, html} = live(conn, ~p"/workspace/account")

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

      {:ok, _view, html} = live(conn, ~p"/workspace/account")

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

      {:ok, _view, html} = live(conn, ~p"/workspace/account")

      assert html =~ Calendar.strftime(ancient, "%Y-%m-%d")
    end
  end

  describe "workspaces section" do
    test "empty state when the user has no memberships", %{conn: conn} do
      {:ok, user} =
        Accounts.sign_in_with_oauth(:google, profile("solo", "solo@example.com"), @tokens)

      conn = Plug.Test.init_test_session(conn, %{"user_id" => user.id})
      {:ok, _view, html} = live(conn, ~p"/workspace/account")

      assert html =~ "You&#39;re not a member of any workspaces yet."
    end

    test "lists every membership with role label + link to the org", %{conn: conn} do
      {:ok, user} =
        Accounts.sign_in_with_oauth(:google, profile("member-user", "m@example.com"), @tokens)

      org_a = org_fixture(creator: user, name: "Alpha Org")
      org_b = org_fixture(name: "Bravo Org")

      # User is a member (not admin) of Bravo Org — exercises the
      # role_label(:member) clause.
      {:ok, _} = GBrain.Orgs.add_member(org_b, user, :member)

      conn = Plug.Test.init_test_session(conn, %{"user_id" => user.id})
      {:ok, _view, html} = live(conn, ~p"/workspace/account")

      assert html =~ "Alpha Org"
      assert html =~ "Bravo Org"
      assert html =~ "Admin"
      assert html =~ "Member"
      assert html =~ "/workspace/orgs/#{org_a.id}"
      assert html =~ "/workspace/orgs/#{org_b.id}"
    end
  end

  describe "identity 'Connected …' relative timestamps" do
    # Exercises the time_ago/1 branches in the LiveView. Backdating the
    # identity row's inserted_at lets us hit each cond branch without
    # waiting wall-clock minutes/hours/days.
    test "an identity inserted minutes ago renders the 'Nm ago' bucket", %{conn: conn} do
      {:ok, user} =
        Accounts.sign_in_with_oauth(:google, profile("min-ago", "min@example.com"), @tokens)

      [identity] = Accounts.list_oauth_identities(user.id, :google)
      backdate_identity!(identity, DateTime.add(DateTime.utc_now(), -7 * 60, :second))

      conn = Plug.Test.init_test_session(conn, %{"user_id" => user.id})
      {:ok, _view, html} = live(conn, ~p"/workspace/account")

      assert html =~ "Connected 7m ago"
    end

    test "an identity inserted hours ago renders the 'Nh ago' bucket", %{conn: conn} do
      {:ok, user} =
        Accounts.sign_in_with_oauth(:google, profile("hour-ago", "hr@example.com"), @tokens)

      [identity] = Accounts.list_oauth_identities(user.id, :google)
      backdate_identity!(identity, DateTime.add(DateTime.utc_now(), -4 * 3600, :second))

      conn = Plug.Test.init_test_session(conn, %{"user_id" => user.id})
      {:ok, _view, html} = live(conn, ~p"/workspace/account")

      assert html =~ "Connected 4h ago"
    end

    test "an identity inserted days ago renders the 'Nd ago' bucket", %{conn: conn} do
      {:ok, user} =
        Accounts.sign_in_with_oauth(:google, profile("day-ago", "day@example.com"), @tokens)

      [identity] = Accounts.list_oauth_identities(user.id, :google)
      backdate_identity!(identity, DateTime.add(DateTime.utc_now(), -5 * 86_400, :second))

      conn = Plug.Test.init_test_session(conn, %{"user_id" => user.id})
      {:ok, _view, html} = live(conn, ~p"/workspace/account")

      assert html =~ "Connected 5d ago"
    end

    test "an identity over a month old falls through to the absolute-date bucket",
         %{conn: conn} do
      {:ok, user} =
        Accounts.sign_in_with_oauth(:google, profile("yr-ago", "yr@example.com"), @tokens)

      [identity] = Accounts.list_oauth_identities(user.id, :google)
      ancient = DateTime.add(DateTime.utc_now(), -90 * 86_400, :second)
      backdate_identity!(identity, ancient)

      conn = Plug.Test.init_test_session(conn, %{"user_id" => user.id})
      {:ok, _view, html} = live(conn, ~p"/workspace/account")

      assert html =~ "Connected " <> Calendar.strftime(ancient, "%b %-d, %Y")
    end

    defp backdate_identity!(identity, %DateTime{} = at) do
      identity
      |> Ecto.Changeset.change(inserted_at: at)
      |> Repo.update!()
    end
  end

  describe "billing section visibility" do
    test "the billing + API-key sections only appear once a Customer row exists",
         %{conn: conn} do
      {:ok, user} =
        Accounts.sign_in_with_oauth(:google, profile("nob", "nobill@example.com"), @tokens)

      conn = Plug.Test.init_test_session(conn, %{"user_id" => user.id})

      # Without a Customer row, neither section renders.
      {:ok, _view, html} = live(conn, ~p"/workspace/account")
      refute html =~ "Open billing portal"
      refute html =~ "API key"

      # Add a Customer; both sections appear.
      {:ok, _} = Customers.ensure_for_user(user, "cus_test_billing_visibility")
      {:ok, _view, html} = live(conn, ~p"/workspace/account")
      assert html =~ "Open billing portal"
      assert html =~ "API key"
    end
  end
end
