defmodule GBrainWeb.Workspace.HarnessChatLiveTest do
  use GBrainWeb.ConnCase, async: true

  import Ecto.Query
  import Phoenix.LiveViewTest
  import GBrain.TestHelpers

  alias GBrain.Harnesses.Machine
  alias GBrain.OpenClaw.Message
  alias GBrain.Repo
  alias Oban.Job

  defp session_as(conn, user) do
    Phoenix.ConnTest.init_test_session(conn, %{user_id: user.id})
  end

  # Insert a running machine for the brain. status :running + external_id set
  # mirrors what `Harnesses.provision/1` produces after a successful adapter call.
  # Also seeds `last_agent_*` columns to a healthy reading so the new
  # `Harnesses.derive_status/1` returns `:running`. Tests that want
  # `:unreachable` or `:degraded` override the relevant attrs.
  defp running_machine!(harness, attrs \\ []) do
    now = DateTime.utc_now()

    attrs =
      Keyword.merge(
        [
          adapter: :docker,
          status: :running,
          external_id: "gbrain-b#{harness.id}",
          last_agent_at: now,
          last_agent_status: :ok,
          last_agent_latency_ms: 12,
          consecutive_failures: 0
        ],
        attrs
      )

    %Machine{
      harness_id: harness.id,
      adapter: attrs[:adapter],
      status: attrs[:status],
      external_id: attrs[:external_id],
      last_agent_at: attrs[:last_agent_at],
      last_agent_status: attrs[:last_agent_status],
      last_agent_latency_ms: attrs[:last_agent_latency_ms],
      consecutive_failures: attrs[:consecutive_failures]
    }
    |> Repo.insert!()
  end

  test "renders the brain name in the sidebar for a member", %{conn: conn} do
    user = user_fixture()
    org = org_fixture(creator: user, name: "Acme Inc")
    harness = harness_fixture(org, name: "Brad's brain")

    {:ok, _view, html} = live(session_as(conn, user), ~p"/workspace/harnesses/#{harness.id}/chat")
    assert html =~ "Brad&#39;s brain"
  end

  test "shows 'Not yet provisioned' when no machine exists", %{conn: conn} do
    user = user_fixture()
    org = org_fixture(creator: user)
    harness = harness_fixture(org)

    {:ok, _view, html} = live(session_as(conn, user), ~p"/workspace/harnesses/#{harness.id}/chat")
    assert html =~ "Not yet provisioned"
  end

  test "non-member is redirected", %{conn: conn} do
    other = user_fixture()
    org = org_fixture()
    harness = harness_fixture(org)

    assert {:error, {:redirect, %{to: "/workspace"}}} =
             live(session_as(conn, other), ~p"/workspace/harnesses/#{harness.id}/chat")
  end

  test "missing harness redirects to workspace", %{conn: conn} do
    user = user_fixture()

    assert {:error, {:redirect, %{to: "/workspace"}}} =
             live(session_as(conn, user), ~p"/workspace/harnesses/9999999/chat")
  end

  test "anonymous visit redirects home", %{conn: conn} do
    org = org_fixture()
    harness = harness_fixture(org)

    assert {:error, {:redirect, %{to: "/"}}} =
             live(conn, ~p"/workspace/harnesses/#{harness.id}/chat")
  end

  describe "chat (running brain)" do
    test "shows the chat form when the brain is running", %{conn: conn} do
      user = user_fixture()
      org = org_fixture(creator: user)
      harness = harness_fixture(org)
      _machine = running_machine!(harness)

      {:ok, _view, html} =
        live(session_as(conn, user), ~p"/workspace/harnesses/#{harness.id}/chat")

      assert html =~ "No messages yet"
      assert html =~ ~s(name="chat[content]")
      assert html =~ "Send"
    end

    test "submitting the form persists the user message and shows it inline", %{conn: conn} do
      user = user_fixture(name: "Brad")
      org = org_fixture(creator: user)
      harness = harness_fixture(org)
      _machine = running_machine!(harness)

      {:ok, view, _html} =
        live(session_as(conn, user), ~p"/workspace/harnesses/#{harness.id}/chat")

      html =
        view
        |> form("form[phx-submit=send]", chat: %{content: "Hello brain"})
        |> render_submit()

      assert html =~ "Hello brain"
      assert html =~ "Brad"

      # Animated thinking bubble appears while we wait for the reply.
      assert html =~ "thinking…"
      assert html =~ "animate-bounce"

      assert %Message{user_id: uid} =
               Repo.get_by(Message, harness_id: harness.id, role: :user, content: "Hello brain")

      assert uid == user.id
    end

    test "rate-limits chat sends per user", %{conn: conn} do
      # Use a freshly-created user so we start with a clean rate-limit
      # bucket — the limiter is process-global.
      user = user_fixture(name: "Spammy")
      org = org_fixture(creator: user)
      harness = harness_fixture(org)
      _machine = running_machine!(harness)

      {:ok, view, _html} =
        live(session_as(conn, user), ~p"/workspace/harnesses/#{harness.id}/chat")

      # Burn through the budget (20 per minute).
      for i <- 1..20 do
        view
        |> form("form[phx-submit=send]", chat: %{content: "msg #{i}"})
        |> render_submit()
      end

      # 21st send should be dropped by the rate limiter — no message row
      # gets persisted. Flash lives in the root layout, which
      # render_submit doesn't include, so we assert on the side effect
      # we actually care about: nothing more makes it to the DB.
      view
      |> form("form[phx-submit=send]", chat: %{content: "one too many"})
      |> render_submit()

      count =
        Repo.one(
          from(m in Message,
            where: m.harness_id == ^harness.id and m.role == :user,
            select: count(m.id)
          )
        )

      assert count == 20
      refute Repo.get_by(Message, harness_id: harness.id, content: "one too many")
    end

    test "renders existing messages on mount", %{conn: conn} do
      user = user_fixture(name: "Brad")
      org = org_fixture(creator: user)
      harness = harness_fixture(org)
      _machine = running_machine!(harness)

      {:ok, _} =
        %{harness_id: harness.id, user_id: user.id, content: "earlier note"}
        |> Message.user_changeset()
        |> Repo.insert()

      {:ok, _view, html} =
        live(session_as(conn, user), ~p"/workspace/harnesses/#{harness.id}/chat")

      assert html =~ "earlier note"
      assert html =~ "Brad"
    end

    test "renders assistant replies as markdown (bold/list/code)", %{conn: conn} do
      user = user_fixture()
      org = org_fixture(creator: user)
      harness = harness_fixture(org)
      _machine = running_machine!(harness)

      {:ok, _} =
        %{harness_id: harness.id, content: "Some **bold** and `code` and:\n\n- one\n- two"}
        |> Message.assistant_changeset()
        |> Repo.insert()

      {:ok, _view, html} =
        live(session_as(conn, user), ~p"/workspace/harnesses/#{harness.id}/chat")

      assert html =~ "<strong>bold</strong>"
      # Earmark renders inline code with class="inline"; match permissively
      assert html =~ ~r{<code[^>]*>code</code>}
      assert html =~ "<li>one</li>"
      assert html =~ "<li>two</li>"
    end

    test "user messages are NOT markdown-rendered (plain text only)", %{conn: conn} do
      user = user_fixture(name: "Brad")
      org = org_fixture(creator: user)
      harness = harness_fixture(org)
      _machine = running_machine!(harness)

      {:ok, _} =
        %{harness_id: harness.id, user_id: user.id, content: "I love **markdown**"}
        |> Message.user_changeset()
        |> Repo.insert()

      {:ok, _view, html} =
        live(session_as(conn, user), ~p"/workspace/harnesses/#{harness.id}/chat")

      # Asterisks should appear literally, NOT rendered as <strong>
      assert html =~ "I love **markdown**"
      refute html =~ "<strong>markdown</strong>"
    end

    test "shows the thinking bubble on mount when the brain has an outstanding request",
         %{conn: conn} do
      user = user_fixture()
      org = org_fixture(creator: user)
      harness = harness_fixture(org)
      _machine = running_machine!(harness)

      # Simulate "the agent is currently thinking" — registry is the
      # source of truth that survives refresh.
      :ok = GBrain.OpenClaw.PendingRegistry.mark_pending(harness.id)

      try do
        {:ok, _view, html} =
          live(session_as(conn, user), ~p"/workspace/harnesses/#{harness.id}/chat")

        assert html =~ "thinking…"
        assert html =~ "animate-bounce"
      after
        GBrain.OpenClaw.PendingRegistry.mark_done(harness.id)
      end
    end

    test "no thinking bubble on mount when nothing is in flight", %{conn: conn} do
      user = user_fixture()
      org = org_fixture(creator: user)
      harness = harness_fixture(org)
      _machine = running_machine!(harness)

      {:ok, _view, html} =
        live(session_as(conn, user), ~p"/workspace/harnesses/#{harness.id}/chat")

      refute html =~ "thinking…"
    end

    test "thread container has the ChatScroll hook for sticky-bottom behavior",
         %{conn: conn} do
      user = user_fixture()
      org = org_fixture(creator: user)
      harness = harness_fixture(org)
      _machine = running_machine!(harness)

      {:ok, _view, html} =
        live(session_as(conn, user), ~p"/workspace/harnesses/#{harness.id}/chat")

      assert html =~ ~s(phx-hook="ChatScroll")
      assert html =~ ~s(id="chat-thread")
    end

    test "footer doesn't show 'Your brains' or 'Delete brain' on the chat page",
         %{conn: conn} do
      user = user_fixture()
      org = org_fixture(creator: user)
      harness = harness_fixture(org)
      _machine = running_machine!(harness)

      {:ok, _view, html} =
        live(session_as(conn, user), ~p"/workspace/harnesses/#{harness.id}/chat")

      refute html =~ "Your brains"
      refute html =~ "Delete brain"
    end

    test "sidebar shows brain name, status, and the user's name in a footer", %{conn: conn} do
      user = user_fixture(name: "Brad")
      org = org_fixture(creator: user, name: "Acme Inc")
      harness = harness_fixture(org, name: "Brad's brain")
      _machine = running_machine!(harness)

      {:ok, _view, html} =
        live(session_as(conn, user), ~p"/workspace/harnesses/#{harness.id}/chat")

      assert html =~ "<aside"
      assert html =~ "Brad&#39;s brain"
      assert html =~ "Running"
      # User name lives in the rail footer, linked to /workspace/account.
      # The /workspace/account link only appears in the sidebar footer
      # on brain pages — there's no workspace header here — so its
      # presence is a reliable signal the footer rendered.
      assert html =~ ~s|href="/workspace/account"|
      assert html =~ "Brad"
      # Org name + brain id no longer render in the rail. The default
      # org is named after the user, so "Brad Gessler · #3" looked
      # like the user's own name appeared next to a useless integer.
      refute html =~ "Acme Inc"
      refute html =~ "##{harness.id}"
      refute html =~ "Sign out"
    end

    test "sidebar flips to 'Unreachable' when last_agent_at goes stale",
         %{conn: conn} do
      user = user_fixture()
      org = org_fixture(creator: user)
      harness = harness_fixture(org)

      # Seed the machine with a stale last_agent_at — older than the
      # 90s freshness window — so derive_status/1 returns :unreachable
      # despite the lifecycle status being :running.
      _machine =
        running_machine!(harness,
          last_agent_at: DateTime.add(DateTime.utc_now(), -300, :second)
        )

      {:ok, _view, html} =
        live(session_as(conn, user), ~p"/workspace/harnesses/#{harness.id}/chat")

      assert html =~ "Unreachable"
      refute html =~ ">Running<"
    end

    test "sidebar shows 'Degraded' when last_agent_status is :degraded",
         %{conn: conn} do
      user = user_fixture()
      org = org_fixture(creator: user)
      harness = harness_fixture(org)

      # Agent is connected and reporting, but its gateway_ok flag is
      # false — the openclaw event loop is hung. The plugin keeps
      # heartbeating; we just see a different last_agent_status.
      _machine = running_machine!(harness, last_agent_status: :degraded)

      {:ok, _view, html} =
        live(session_as(conn, user), ~p"/workspace/harnesses/#{harness.id}/chat")

      assert html =~ "Degraded"
      refute html =~ ">Running<"
    end

    test "sidebar's brain name links to /workspace so the user can get out", %{conn: conn} do
      user = user_fixture(name: "Brad")
      org = org_fixture(creator: user)
      harness = harness_fixture(org, name: "Brad's brain")
      _machine = running_machine!(harness)

      {:ok, _view, html} =
        live(session_as(conn, user), ~p"/workspace/harnesses/#{harness.id}/chat")

      # Brain name is the "exit" affordance: clicking it lands you back
      # on /workspace (the brain list). The user footer at the bottom
      # of the rail also links out — to /workspace/account.
      assert html =~ ~s(href="/workspace")
    end

    test "no rename input on the chat page", %{conn: conn} do
      user = user_fixture()
      org = org_fixture(creator: user)
      harness = harness_fixture(org)
      _machine = running_machine!(harness)

      {:ok, _view, html} =
        live(session_as(conn, user), ~p"/workspace/harnesses/#{harness.id}/chat")

      refute html =~ ~s(name="brain[name]")
      refute html =~ ~s(phx-submit="rename")
    end

    test "composer is a textarea wired to the ChatComposer hook", %{conn: conn} do
      user = user_fixture()
      org = org_fixture(creator: user)
      harness = harness_fixture(org)
      _machine = running_machine!(harness)

      {:ok, _view, html} =
        live(session_as(conn, user), ~p"/workspace/harnesses/#{harness.id}/chat")

      assert html =~ ~s(<textarea)
      assert html =~ ~s(name="chat[content]")
      assert html =~ ~s(phx-hook="ChatComposer")
    end

    test "system messages render as inline metadata, not as a fake brain reply",
         %{conn: conn} do
      user = user_fixture()
      org = org_fixture(creator: user)
      harness = harness_fixture(org)
      _machine = running_machine!(harness)

      {:ok, _} =
        %{harness_id: harness.id, content: "Gateway closed unexpectedly"}
        |> Message.system_changeset()
        |> Repo.insert()

      {:ok, _view, html} =
        live(session_as(conn, user), ~p"/workspace/harnesses/#{harness.id}/chat")

      # Text shows up.
      assert html =~ "Gateway closed unexpectedly"
      # Italic inline-divider styling, not the avatar+name+content layout.
      assert html =~ "italic"
      # And it does NOT come with a chat-prose markdown block (that's
      # what assistant replies use). System messages are pure text.
      refute html =~
               ~s(<div class="chat-prose mt-1 break-words">\n      <p>Gateway closed unexpectedly</p>)
    end

    test "every message — mine, teammates', agent — is left-aligned with author + avatar",
         %{conn: conn} do
      me = user_fixture(name: "Me")
      teammate = user_fixture(name: "Teammate")
      org = org_fixture(creator: me)

      {:ok, _} =
        %{org_id: org.id, user_id: teammate.id, role: :member}
        |> GBrain.Orgs.Membership.changeset()
        |> Repo.insert()

      harness = harness_fixture(org)
      _machine = running_machine!(harness)

      {:ok, _} =
        %{harness_id: harness.id, user_id: me.id, content: "from me"}
        |> Message.user_changeset()
        |> Repo.insert()

      {:ok, _} =
        %{harness_id: harness.id, user_id: teammate.id, content: "from teammate"}
        |> Message.user_changeset()
        |> Repo.insert()

      {:ok, _} =
        %{harness_id: harness.id, content: "from the brain"}
        |> Message.assistant_changeset()
        |> Repo.insert()

      {:ok, _view, html} = live(session_as(conn, me), ~p"/workspace/harnesses/#{harness.id}/chat")

      # All three messages render with their author name + content.
      assert html =~ "from me"
      assert html =~ "Me"
      assert html =~ "from teammate"
      assert html =~ "Teammate"
      assert html =~ "from the brain"

      # No right-alignment anywhere on the chat thread.
      refute html =~ "justify-end"
      refute html =~ "text-right"
    end
  end

  describe "URL routing" do
    test "the legacy /workspace/harnesses/:id (without /chat) returns 404",
         %{conn: conn} do
      user = user_fixture()
      org = org_fixture(creator: user)
      harness = harness_fixture(org)

      conn = get(session_as(conn, user), "/workspace/harnesses/#{harness.id}")
      assert conn.status == 404
    end
  end

  describe "provisioning failed pane" do
    # The /chat page is the surface where users land when they hit the
    # workspace; if provisioning failed, we show them what went wrong
    # plus a "Try again" link to the reprovision confirmation. The
    # render path was previously uncovered.
    defp insert_failed_provision_job!(harness, errors) do
      Job.new(%{harness_id: harness.id}, worker: "GBrain.Workers.ProvisionHarness")
      |> Ecto.Changeset.change(%{state: "discarded", errors: errors})
      |> Repo.insert!()
    end

    test "shows the 'Try again' link when the last provision job is discarded",
         %{conn: conn} do
      user = user_fixture()
      org = org_fixture(creator: user)
      harness = harness_fixture(org)

      _ = insert_failed_provision_job!(harness, [%{"error" => "image pull failed"}])

      {:ok, _view, html} =
        live(session_as(conn, user), ~p"/workspace/harnesses/#{harness.id}/chat")

      assert html =~ "Provisioning failed"
      assert html =~ "Try again"
      assert html =~ "/workspace/harnesses/#{harness.id}/confirmation?intent=reprovision"
    end

    test "renders the generic copy when no diagnose hint matches the error",
         %{conn: conn} do
      user = user_fixture()
      org = org_fixture(creator: user)
      harness = harness_fixture(org)

      _ = insert_failed_provision_job!(harness, [%{"error" => "an entirely unfamiliar error"}])

      {:ok, _view, html} =
        live(session_as(conn, user), ~p"/workspace/harnesses/#{harness.id}/chat")

      # Falls through to the catch-all copy when no `diagnose/1` clause
      # matches the worker error. Covers the `<%= else %>` branch in
      # `provision_failed/1`.
      assert html =~ "couldn&#39;t bring this brain online"
    end

    test "no 'Try again' panel when the provision job is still running (state: executing)",
         %{conn: conn} do
      user = user_fixture()
      org = org_fixture(creator: user)
      harness = harness_fixture(org)

      Job.new(%{harness_id: harness.id}, worker: "GBrain.Workers.ProvisionHarness")
      |> Ecto.Changeset.change(%{state: "executing"})
      |> Repo.insert!()

      {:ok, _view, html} =
        live(session_as(conn, user), ~p"/workspace/harnesses/#{harness.id}/chat")

      # Worker still in flight — show the generic "isn't ready yet"
      # pane, NOT the failure copy.
      refute html =~ "Provisioning failed"
      assert html =~ "isn&#39;t ready yet"
    end
  end

  describe "agent silent pane" do
    # When the brain's machine exists but the in-container agent isn't
    # checking in (status :unreachable / :degraded), we show a
    # different pane than "not yet provisioned". The compute-health
    # probe drives the headline if it returned anything actionable.

    test "renders the unreachable copy when the agent has gone silent on a healthy machine",
         %{conn: conn} do
      user = user_fixture()
      org = org_fixture(creator: user)
      harness = harness_fixture(org)

      # Machine is :running on the host, but last_agent_at is stale —
      # agent presence freshness window expired. derive_status/1 →
      # :unreachable.
      _machine =
        running_machine!(harness,
          last_agent_at: DateTime.add(DateTime.utc_now(), -3600, :second),
          last_agent_status: :ok
        )

      {:ok, _view, html} =
        live(session_as(conn, user), ~p"/workspace/harnesses/#{harness.id}/chat")

      assert html =~ "Brain isn&#39;t responding right now"
      refute html =~ "Re-check"
    end

    test "renders the degraded copy when the brain reports gateway_ok=false",
         %{conn: conn} do
      user = user_fixture()
      org = org_fixture(creator: user)
      harness = harness_fixture(org)

      _machine =
        running_machine!(harness,
          last_agent_at: DateTime.utc_now(),
          last_agent_status: :degraded
        )

      {:ok, _view, html} =
        live(session_as(conn, user), ~p"/workspace/harnesses/#{harness.id}/chat")

      assert html =~ "Harness is reporting trouble"
    end

    test "Re-check button re-triggers compute-health probe", %{conn: conn} do
      user = user_fixture()
      org = org_fixture(creator: user)
      harness = harness_fixture(org)

      # Stale presence + the stub adapter's default healthy snapshot
      # → status_kind == :silent, compute_health is :ok-style. The
      # Re-check button isn't shown for the :ok compute health path
      # (show_recheck? = false), so we exercise the handler directly.
      _machine =
        running_machine!(harness,
          last_agent_at: DateTime.add(DateTime.utc_now(), -3600, :second),
          last_agent_status: :ok
        )

      {:ok, view, _html} =
        live(session_as(conn, user), ~p"/workspace/harnesses/#{harness.id}/chat")

      # Send the event directly — covers the recheck_compute handler.
      assert render_hook(view, "recheck_compute") =~ "isn&#39;t responding"
    end
  end

  describe "setup details persistence" do
    test "seeds the setup-details panel from the persisted timeline on cold mount",
         %{conn: conn} do
      # The chat LV used to start with @log = [] and only fill it from
      # PubSub, so a refresh hid every provision-flow event the user
      # had just seen mid-boot. Persistence + cold-mount seeding fix
      # that — `Harnesses.log_persistent/2` writes to the transitions
      # timeline, and the LV reads the timeline back on mount.
      user = user_fixture()
      org = org_fixture(creator: user)
      harness = harness_fixture(org)

      # Mid-provision shape: the brain isn't ready yet (`:silent` /
      # not-ready pane), so the setup details panel actually renders.
      # Setting last_agent_at to nil lands in `:unreachable`.
      _machine =
        running_machine!(harness,
          status: :degraded,
          last_agent_at: nil,
          last_agent_status: nil
        )

      :ok = GBrain.Harnesses.log_persistent(harness, "Creating volume…")
      :ok = GBrain.Harnesses.log_persistent(harness, "Volume ready (vol_xyz)")

      # Sanity: the helper actually wrote to the transitions timeline.
      timeline = GBrain.Harnesses.Lifecycle.timeline(harness)
      assert Enum.any?(timeline, &(&1.reason == "Creating volume…"))
      assert Enum.any?(timeline, &(&1.reason == "Volume ready (vol_xyz)"))

      {:ok, _lv, html} =
        live(session_as(conn, user), "/workspace/harnesses/#{harness.id}/chat")

      assert html =~ "Setup details"
      assert html =~ "Creating volume"
      assert html =~ "Volume ready (vol_xyz)"
    end
  end
end
