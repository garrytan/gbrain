defmodule GStackWeb.BrainLiveTest do
  use GStackWeb.ConnCase, async: true

  import Phoenix.LiveViewTest
  import GStack.TestHelpers

  alias GStack.Tenants
  alias GStackWeb.Plugs.CurrentTenant

  defp session_as(conn, tenant, opts \\ []) do
    conn = Plug.Test.init_test_session(conn, %{})
    conn = CurrentTenant.put_current_tenant(conn, tenant)

    case Keyword.get(opts, :pitched_ability) do
      nil -> conn
      id -> CurrentTenant.put_pitched_ability(conn, id)
    end
  end

  test "pending tenant shows 'Turn brain on' button", %{conn: conn} do
    tenant = tenant_fixture(%{slug: "just-paid"})
    conn = session_as(conn, tenant)

    {:ok, _view, html} = live(conn, ~p"/brain")
    assert html =~ "Turn it on"
    assert html =~ "Turn brain on"
    assert html =~ "Your brain is ready to go"
  end

  test "top bar links to the account page for signed-in users", %{conn: conn} do
    {:ok, user} =
      GStack.Accounts.sign_in_with_oauth(
        :google,
        %{sub: "brain-nav", email: "brain@example.com", name: "B", picture: nil},
        %{access_token: "t", refresh_token: "r", expires_in: 60}
      )

    tenant = tenant_fixture(%{slug: "brain-nav-test", user_id: user.id})

    conn =
      conn
      |> Plug.Test.init_test_session(%{"user_id" => user.id})
      |> CurrentTenant.put_current_tenant(tenant)

    {:ok, _view, html} = live(conn, ~p"/brain")
    assert html =~ "Account"
    assert html =~ ~s(href="/account")
  end

  test "pending tenant accessible via /brain/:slug", %{conn: conn} do
    tenant = tenant_fixture(%{slug: "slug-access"})
    conn = session_as(conn, tenant)

    {:ok, _view, html} = live(conn, ~p"/brain/slug-access")
    assert html =~ "Turn brain on"
  end

  test "redirects to / when there's no current_tenant in the session", %{conn: conn} do
    assert {:error, {:redirect, %{to: "/"}}} = live(conn, ~p"/brain")
  end

  test "provisioning shows step-by-step progress", %{conn: conn} do
    tenant = tenant_fixture(%{slug: "waking-soon", status: :provisioning})
    conn = session_as(conn, tenant)

    {:ok, _view, html} = live(conn, ~p"/brain")
    assert html =~ "Waking up your brain"
    assert html =~ "Creating storage"
    assert html =~ "Starting machine"
    assert html =~ "Booting up"
  end

  test "provisioning with connected channels shows channel names in steps", %{conn: conn} do
    tenant = tenant_fixture(%{slug: "has-gmail", status: :provisioning})
    {:ok, tenant} = Tenants.set_channel_connected(tenant, :gmail)
    conn = session_as(conn, tenant)

    {:ok, _view, html} = live(conn, ~p"/brain")
    assert html =~ "Connecting Gmail"
  end

  test "progress events update the active step", %{conn: conn} do
    tenant = tenant_fixture(%{slug: "progress-test", status: :provisioning})
    conn = session_as(conn, tenant)

    {:ok, view, html} = live(conn, ~p"/brain")
    assert html =~ "Waking up your brain"

    send(view.pid, {:provision_progress, :creating_storage})
    html = render(view)
    assert html =~ "step-active"
    assert html =~ "Creating storage"

    send(view.pid, {:provision_progress, :starting_machine})
    html = render(view)
    # creating_storage should now be done
    assert html =~ "step-done"
  end

  test "when awake, shows chat interface", %{conn: conn} do
    tenant = tenant_fixture(%{slug: "all-set", status: :ready_for_onboarding})
    {:ok, tenant} = Tenants.set_channel_connected(tenant, :gmail)
    conn = session_as(conn, tenant)

    {:ok, _view, html} = live(conn, ~p"/brain")
    assert html =~ "Your brain is ready"
    assert html =~ "Talk to your brain"
    assert html =~ "Say something"
  end

  test "refreshes when it receives the :ready broadcast", %{conn: conn} do
    tenant = tenant_fixture(%{slug: "refresh-me", status: :provisioning})
    conn = session_as(conn, tenant)

    {:ok, view, html} = live(conn, ~p"/brain")
    assert html =~ "Waking up your brain"

    {:ok, _} =
      Tenants.complete_provisioning(tenant, %{
        machine_id: "m",
        volume_id: "v",
        host: "localhost",
        port: 18_999,
        gbrain_ref: "r"
      })

    send(view.pid, :ready)

    refreshed = render(view)
    assert refreshed =~ "Your brain is ready"
    refute refreshed =~ "Waking up your brain"
  end

  # ── Chat flow (openclaw agent backend) ──────────────────────────

  defmodule ChatFakeAdapter do
    @moduledoc "Adapter for BrainLive chat tests — replies from Process dict."
    @behaviour GStack.Infra.MachineAdapter
    def create_volume(_, _opts \\ []), do: {:ok, %{id: "v"}}
    def destroy_volume(_), do: :ok
    def create_machine(_, _opts \\ []), do: {:ok, %{id: "m", endpoint: %{host: "h", port: 1}}}
    def start_machine(_), do: :ok
    def stop_machine(_), do: :ok
    def restart_machine(_), do: :ok
    def destroy_machine(_), do: :ok
    def get_status(_), do: {:ok, :started}

    def exec(_id, _cmd) do
      # Allow the caller to hang forever (used to test cancel and slow-hint)
      # or to return a controllable response.
      case :persistent_term.get({__MODULE__, :reply}, {:ok, "ok\n"}) do
        :hang ->
          Process.sleep(:infinity)

        reply ->
          reply
      end
    end
  end

  defp with_chat_adapter(reply, fun) do
    prev = Application.get_env(:gstack, :machine_adapter)
    Application.put_env(:gstack, :machine_adapter, ChatFakeAdapter)
    :persistent_term.put({ChatFakeAdapter, :reply}, reply)

    try do
      fun.()
    after
      Application.put_env(:gstack, :machine_adapter, prev)
      :persistent_term.erase({ChatFakeAdapter, :reply})
    end
  end

  defp live_chat(conn, slug \\ "chat-ready") do
    tenant = tenant_fixture(%{slug: slug, status: :ready_for_onboarding, machine_id: "mach-x"})
    conn = session_as(conn, tenant)
    live(conn, ~p"/brain")
  end

  defp await_render(view, wait_for, timeout_ms \\ 3_000) do
    deadline = System.monotonic_time(:millisecond) + timeout_ms

    Stream.repeatedly(fn ->
      html = render(view)
      if html =~ wait_for, do: html, else: nil
    end)
    |> Enum.find(fn
      nil ->
        if System.monotonic_time(:millisecond) > deadline do
          flunk("timed out waiting for #{inspect(wait_for)} in rendered HTML")
        else
          Process.sleep(25)
          false
        end

      _html ->
        true
    end)
    |> case do
      true -> render(view)
      html -> html
    end
  end

  test "empty message submit is a no-op", %{conn: conn} do
    with_chat_adapter({:ok, "reply"}, fn ->
      {:ok, view, _html} = live_chat(conn)

      html = view |> form("form", %{"message" => ""}) |> render_submit()

      # Still in the "listening" placeholder state, no thinking indicator
      assert html =~ "your brain is listening"
      refute html =~ "thinking-dots"
    end)
  end

  test "submitting a message renders the reply from the agent", %{conn: conn} do
    with_chat_adapter({:ok, "the answer is 42"}, fn ->
      {:ok, view, _} = live_chat(conn)

      view |> form("form", %{"message" => "what is the meaning of life?"}) |> render_submit()

      html = await_render(view, "the answer is 42")
      assert html =~ "what is the meaning of life?"
      refute html =~ "thinking-dots"
    end)
  end

  test "adapter error renders the fallback copy", %{conn: conn} do
    with_chat_adapter({:error, :boom}, fn ->
      {:ok, view, _} = live_chat(conn)

      view |> form("form", %{"message" => "hi"}) |> render_submit()

      # ask/3 retries once with a 1s backoff — give it room
      html = await_render(view, "I couldn&#39;t process that right now", 5_000)
      refute html =~ "thinking-dots"
    end)
  end

  test ":slow_hint assigns sending_slow? when ref matches", %{conn: conn} do
    with_chat_adapter(:hang, fn ->
      {:ok, view, _} = live_chat(conn)

      view |> form("form", %{"message" => "slow please"}) |> render_submit()
      assert render(view) =~ "thinking-dots"

      state = :sys.get_state(view.pid).socket.assigns
      send(view.pid, {:slow_hint, state.sending_ref})

      html = render(view)
      assert html =~ "Thinking"
      assert html =~ "usually takes"
      assert html =~ "Cancel"
    end)
  end

  test ":slow_hint is a no-op when the ref doesn't match the current send", %{conn: conn} do
    with_chat_adapter(:hang, fn ->
      {:ok, view, _} = live_chat(conn)

      view |> form("form", %{"message" => "slow please"}) |> render_submit()

      send(view.pid, {:slow_hint, make_ref()})
      html = render(view)

      refute html =~ "usually takes"
      refute html =~ "Cancel"
    end)
  end

  test "cancel_message kills the task and writes 'Cancelled.' in place", %{conn: conn} do
    with_chat_adapter(:hang, fn ->
      {:ok, view, _} = live_chat(conn)

      view |> form("form", %{"message" => "run forever"}) |> render_submit()

      # Force the slow-hint so the Cancel button is in the DOM
      state = :sys.get_state(view.pid).socket.assigns
      send(view.pid, {:slow_hint, state.sending_ref})

      html = render_click(view, "cancel_message", %{})
      assert html =~ "Cancelled."
      refute html =~ "thinking-dots"
    end)
  end

  test "brain replies render markdown as HTML", %{conn: conn} do
    reply = "Here's a list:\n\n- **one**\n- two\n\nAnd `inline code`."

    with_chat_adapter({:ok, reply}, fn ->
      {:ok, view, _} = live_chat(conn)

      view |> form("form", %{"message" => "give me a list"}) |> render_submit()

      html = await_render(view, "<strong>one</strong>")
      assert html =~ "<ul>"
      assert html =~ "<li><strong>one</strong></li>"
      assert html =~ ~r|<code[^>]*>inline code</code>|
      # Raw markdown source should not leak through.
      refute html =~ "**one**"
    end)
  end

  test "brain reply markdown escapes raw HTML the model might emit", %{conn: conn} do
    with_chat_adapter({:ok, "Run <script>alert('xss')</script> now"}, fn ->
      {:ok, view, _} = live_chat(conn)

      view |> form("form", %{"message" => "inject"}) |> render_submit()

      html = await_render(view, "alert")
      refute html =~ "<script>alert"
      assert html =~ "&lt;script&gt;"
    end)
  end

  test "a task crash ({:DOWN, ref, ...}) renders the fallback message", %{conn: conn} do
    with_chat_adapter(:hang, fn ->
      {:ok, view, _} = live_chat(conn)

      view |> form("form", %{"message" => "about to crash"}) |> render_submit()
      state = :sys.get_state(view.pid).socket.assigns

      send(view.pid, {:DOWN, state.sending_ref, :process, state.sending_pid, :killed})
      html = render(view)

      assert html =~ "Something went wrong"
      refute html =~ "thinking-dots"
    end)
  end
end
