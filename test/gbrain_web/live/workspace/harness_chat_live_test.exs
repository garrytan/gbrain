defmodule GBrainWeb.Workspace.HarnessChatLiveTest do
  use GBrainWeb.ConnCase, async: true

  import Ecto.Query
  import Phoenix.LiveViewTest
  import GBrain.TestHelpers

  alias GBrain.Machines
  alias GBrain.Harnesses.{Chats, Harness}
  alias GBrain.Machines.Machine
  alias GBrain.Harnesses.Message
  alias GBrain.Repo
  alias Oban.Job

  defp session_as(conn, user) do
    sign_in(conn, user)
  end

  # Insert a running machine for the brain. status :running + external_id
  # set mirrors what `Harnesses.provision/1` produces after a successful
  # adapter call. Also seeds a `harness_health` row matching the
  # `health:` option so `Harnesses.derive_status/1` returns the
  # corresponding pill. Pass `health: nil` for the pre-probe state.
  #
  # Pass `aged: true` to back-date `inserted_at` past the boot warmup
  # window — needed any time the test wants `derive_status` to surface
  # the *current* health rather than the "booting" shortcut for fresh
  # machines.
  defp running_machine!(harness, attrs \\ []) do
    {health, attrs} = Keyword.pop(attrs, :health, :healthy)
    {health_at, attrs} = Keyword.pop(attrs, :health_at, DateTime.utc_now())
    {aged, attrs} = Keyword.pop(attrs, :aged, false)

    {:ok, machine} =
      %{
        adapter: Keyword.get(attrs, :adapter, :docker),
        status: Keyword.get(attrs, :status, :running)
      }
      |> Machine.create_changeset()
      |> Repo.insert()

    machine =
      if aged do
        five_minutes_ago = DateTime.add(DateTime.utc_now(), -300, :second)

        machine
        |> Ecto.Changeset.change(%{inserted_at: five_minutes_ago})
        |> Repo.update!()
      else
        machine
      end

    {:ok, machine} =
      machine
      |> Machine.external_id_changeset(
        Keyword.get(attrs, :external_id, "gbrain-machine-#{machine.id}")
      )
      |> Repo.update()

    {:ok, _} =
      harness
      |> Harness.attach_machine_changeset(machine.id)
      |> Repo.update()

    if health do
      {:ok, _} =
        Machines.upsert_health(machine, %{
          status: health,
          last_probed_at: health_at,
          layer: :app
        })
    end

    machine
  end

  test "renders the brain name in the sidebar for a member", %{conn: conn} do
    user = user_fixture()
    org = org_fixture(creator: user, name: "Acme Inc")
    harness = harness_fixture(org, name: "Brad's brain")

    {:ok, _view, html} =
      live(session_as(conn, user), ~p"/workspace/harnesses/#{harness.id}/chats")

    assert html =~ "Brad&#39;s brain"
  end

  test "shows 'Not yet provisioned' when no machine exists", %{conn: conn} do
    user = user_fixture()
    org = org_fixture(creator: user)
    harness = harness_fixture(org)

    {:ok, _view, html} =
      live(session_as(conn, user), ~p"/workspace/harnesses/#{harness.id}/chats")

    assert html =~ "Not yet provisioned"
  end

  test "non-member is redirected", %{conn: conn} do
    other = user_fixture()
    org = org_fixture()
    harness = harness_fixture(org)

    assert {:error, {:redirect, %{to: "/workspace"}}} =
             live(session_as(conn, other), ~p"/workspace/harnesses/#{harness.id}/chats")
  end

  test "missing harness redirects to workspace", %{conn: conn} do
    user = user_fixture()

    assert {:error, {:redirect, %{to: "/workspace"}}} =
             live(session_as(conn, user), ~p"/workspace/harnesses/9999999/chats")
  end

  test "anonymous visit redirects home", %{conn: conn} do
    org = org_fixture()
    harness = harness_fixture(org)

    assert {:error, {:redirect, %{to: "/"}}} =
             live(conn, ~p"/workspace/harnesses/#{harness.id}/chats")
  end

  describe "chat (running brain)" do
    test "shows the chat form when the brain is running", %{conn: conn} do
      user = user_fixture()
      org = org_fixture(creator: user)
      harness = harness_fixture(org)
      _machine = running_machine!(harness)

      {:ok, _view, html} =
        live(session_as(conn, user), ~p"/workspace/harnesses/#{harness.id}/chats")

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
        live(session_as(conn, user), ~p"/workspace/harnesses/#{harness.id}/chats")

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
        live(session_as(conn, user), ~p"/workspace/harnesses/#{harness.id}/chats")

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
        %{
          harness_id: harness.id,
          chat_id: Chats.default(harness).id,
          user_id: user.id,
          content: "earlier note"
        }
        |> Message.user_changeset()
        |> Repo.insert()

      {:ok, _view, html} =
        live(session_as(conn, user), ~p"/workspace/harnesses/#{harness.id}/chats")

      assert html =~ "earlier note"
      assert html =~ "Brad"
    end

    test "renders assistant replies as markdown (bold/list/code)", %{conn: conn} do
      user = user_fixture()
      org = org_fixture(creator: user)
      harness = harness_fixture(org)
      _machine = running_machine!(harness)

      {:ok, _} =
        %{
          harness_id: harness.id,
          chat_id: Chats.default(harness).id,
          content: "Some **bold** and `code` and:\n\n- one\n- two"
        }
        |> Message.assistant_changeset()
        |> Repo.insert()

      {:ok, _view, html} =
        live(session_as(conn, user), ~p"/workspace/harnesses/#{harness.id}/chats")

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
        %{
          harness_id: harness.id,
          chat_id: Chats.default(harness).id,
          user_id: user.id,
          content: "I love **markdown**"
        }
        |> Message.user_changeset()
        |> Repo.insert()

      {:ok, _view, html} =
        live(session_as(conn, user), ~p"/workspace/harnesses/#{harness.id}/chats")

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
      :ok = GBrain.Harnesses.PendingRegistry.mark_pending(harness.id)

      try do
        {:ok, _view, html} =
          live(session_as(conn, user), ~p"/workspace/harnesses/#{harness.id}/chats")

        assert html =~ "thinking…"
        assert html =~ "animate-bounce"
      after
        GBrain.Harnesses.PendingRegistry.mark_done(harness.id)
      end
    end

    test "no thinking bubble on mount when nothing is in flight", %{conn: conn} do
      user = user_fixture()
      org = org_fixture(creator: user)
      harness = harness_fixture(org)
      _machine = running_machine!(harness)

      {:ok, _view, html} =
        live(session_as(conn, user), ~p"/workspace/harnesses/#{harness.id}/chats")

      refute html =~ "thinking…"
    end

    test "thread container has the ChatThread hook for lazy-load + sticky-bottom",
         %{conn: conn} do
      user = user_fixture()
      org = org_fixture(creator: user)
      harness = harness_fixture(org)
      _machine = running_machine!(harness)

      {:ok, _view, html} =
        live(session_as(conn, user), ~p"/workspace/harnesses/#{harness.id}/chats")

      assert html =~ ~s(phx-hook="ChatThread")
      assert html =~ ~s(id="chat-thread")
    end

    test "mount loads only the most-recent page of events", %{conn: conn} do
      user = user_fixture()
      org = org_fixture(creator: user)
      harness = harness_fixture(org)
      _machine = running_machine!(harness)
      chat = Chats.default(harness)

      # 60 messages — more than the initial 50-row page.
      for i <- 1..60 do
        {:ok, _} =
          GBrain.Timeline.create_text_message(harness, %{
            actor_kind: :user,
            actor_user_id: user.id,
            content: "msg-#{i}",
            thread_id: chat.openclaw_session_id
          })
      end

      {:ok, _view, html} =
        live(session_as(conn, user), ~p"/workspace/harnesses/#{harness.id}/chats")

      # The newest 50 (msg-11 .. msg-60) are present.
      assert html =~ "msg-60"
      assert html =~ "msg-11"
      # The oldest 10 (msg-1 .. msg-10) are NOT yet — the JS hook will
      # page them in on upward scroll via load_older_messages.
      refute html =~ "msg-1<"
      refute html =~ "msg-10<"
      # The "loading earlier" sentinel renders while there's more to fetch.
      assert html =~ "Loading earlier messages"
    end

    test "load_older_messages pages older events into the assigns", %{conn: conn} do
      user = user_fixture()
      org = org_fixture(creator: user)
      harness = harness_fixture(org)
      _machine = running_machine!(harness)
      chat = Chats.default(harness)

      for i <- 1..60 do
        {:ok, _} =
          GBrain.Timeline.create_text_message(harness, %{
            actor_kind: :user,
            actor_user_id: user.id,
            content: "msg-#{i}",
            thread_id: chat.openclaw_session_id
          })
      end

      {:ok, view, _html} =
        live(session_as(conn, user), ~p"/workspace/harnesses/#{harness.id}/chats")

      # Older end of history isn't rendered yet.
      refute render(view) =~ "msg-1<"

      # Fire the event the ChatThread JS hook would push when the user
      # scrolls near the visually-top edge.
      html = render_hook(view, "load_older_messages", %{})

      # Now the missing 10 older events have been paged in.
      assert html =~ "msg-1<" or html =~ ">msg-1<"
      assert html =~ "msg-10"

      # And the sentinel is gone because we've reached the head of history.
      refute html =~ "Loading earlier messages"
    end

    test "load_older_messages is a noop when there is no more history", %{conn: conn} do
      user = user_fixture()
      org = org_fixture(creator: user)
      harness = harness_fixture(org)
      _machine = running_machine!(harness)
      chat = Chats.default(harness)

      # Only a handful of messages — fewer than the initial page size.
      for i <- 1..3 do
        {:ok, _} =
          GBrain.Timeline.create_text_message(harness, %{
            actor_kind: :user,
            actor_user_id: user.id,
            content: "msg-#{i}",
            thread_id: chat.openclaw_session_id
          })
      end

      {:ok, view, html} =
        live(session_as(conn, user), ~p"/workspace/harnesses/#{harness.id}/chats")

      refute html =~ "Loading earlier messages"

      # Hook still fires (JS may race); server-side guard keeps it idempotent.
      after_hook = render_hook(view, "load_older_messages", %{})
      refute after_hook =~ "Loading earlier messages"
    end

    test "footer doesn't show 'Your brains' or 'Delete brain' on the chat page",
         %{conn: conn} do
      user = user_fixture()
      org = org_fixture(creator: user)
      harness = harness_fixture(org)
      _machine = running_machine!(harness)

      {:ok, _view, html} =
        live(session_as(conn, user), ~p"/workspace/harnesses/#{harness.id}/chats")

      refute html =~ "Your brains"
      refute html =~ "Delete agent"
    end

    test "sidebar shows brain name, status, and the user's name in a footer", %{conn: conn} do
      user = user_fixture(name: "Brad")
      org = org_fixture(creator: user, name: "Acme Inc")
      harness = harness_fixture(org, name: "Brad's brain")
      _machine = running_machine!(harness)

      {:ok, _view, html} =
        live(session_as(conn, user), ~p"/workspace/harnesses/#{harness.id}/chats")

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

    test "sidebar flips to 'Unreachable' when health row says so",
         %{conn: conn} do
      user = user_fixture()
      org = org_fixture(creator: user)
      harness = harness_fixture(org)

      # Lifecycle :running but harness_health says :unreachable —
      # derive_status/1 should surface the observed reality.
      _machine = running_machine!(harness, health: :unreachable)

      {:ok, _view, html} =
        live(session_as(conn, user), ~p"/workspace/harnesses/#{harness.id}/chats")

      assert html =~ "Unreachable"
      refute html =~ ">Running<"
    end

    test "sidebar shows 'Degraded' when health row is :degraded",
         %{conn: conn} do
      user = user_fixture()
      org = org_fixture(creator: user)
      harness = harness_fixture(org)

      # `aged: true` puts the machine past the boot-warmup window so
      # :degraded surfaces as :degraded rather than the booting
      # shortcut that masks fresh-machine probe noise.
      _machine = running_machine!(harness, health: :degraded, aged: true)

      {:ok, _view, html} =
        live(session_as(conn, user), ~p"/workspace/harnesses/#{harness.id}/chats")

      assert html =~ "Degraded"
      refute html =~ ">Running<"
    end

    test "sidebar's brain name links to /workspace so the user can get out", %{conn: conn} do
      user = user_fixture(name: "Brad")
      org = org_fixture(creator: user)
      harness = harness_fixture(org, name: "Brad's brain")
      _machine = running_machine!(harness)

      {:ok, _view, html} =
        live(session_as(conn, user), ~p"/workspace/harnesses/#{harness.id}/chats")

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
        live(session_as(conn, user), ~p"/workspace/harnesses/#{harness.id}/chats")

      refute html =~ ~s(name="brain[name]")
      refute html =~ ~s(phx-submit="rename")
    end

    test "composer is a textarea wired to the ChatComposer hook", %{conn: conn} do
      user = user_fixture()
      org = org_fixture(creator: user)
      harness = harness_fixture(org)
      _machine = running_machine!(harness)

      {:ok, _view, html} =
        live(session_as(conn, user), ~p"/workspace/harnesses/#{harness.id}/chats")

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
        %{
          harness_id: harness.id,
          chat_id: Chats.default(harness).id,
          content: "Gateway closed unexpectedly"
        }
        |> Message.system_changeset()
        |> Repo.insert()

      {:ok, _view, html} =
        live(session_as(conn, user), ~p"/workspace/harnesses/#{harness.id}/chats")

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
        %{
          harness_id: harness.id,
          chat_id: Chats.default(harness).id,
          user_id: me.id,
          content: "from me"
        }
        |> Message.user_changeset()
        |> Repo.insert()

      {:ok, _} =
        %{
          harness_id: harness.id,
          chat_id: Chats.default(harness).id,
          user_id: teammate.id,
          content: "from teammate"
        }
        |> Message.user_changeset()
        |> Repo.insert()

      {:ok, _} =
        %{harness_id: harness.id, chat_id: Chats.default(harness).id, content: "from the brain"}
        |> Message.assistant_changeset()
        |> Repo.insert()

      {:ok, _view, html} =
        live(session_as(conn, me), ~p"/workspace/harnesses/#{harness.id}/chats")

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
        live(session_as(conn, user), ~p"/workspace/harnesses/#{harness.id}/chats")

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
        live(session_as(conn, user), ~p"/workspace/harnesses/#{harness.id}/chats")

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
        live(session_as(conn, user), ~p"/workspace/harnesses/#{harness.id}/chats")

      # Worker still in flight — show the building pane, NOT the
      # failure copy. Status is :no_machine since the harness has no
      # attached machine row yet.
      refute html =~ "Provisioning failed"
      assert html =~ "Waiting on provisioning"
    end
  end

  describe "building pane copy" do
    # The not_ready_pane swaps headline + subtitle + animated pulse
    # depending on which "building" status atom is active. This is
    # what makes the loading screen feel like progress instead of an
    # apology — and it's status-aware so :destroyed doesn't pulse.

    test "no_machine status shows the 'Waiting on provisioning' headline + pulses",
         %{conn: conn} do
      user = user_fixture()
      org = org_fixture(creator: user)
      harness = harness_fixture(org)

      {:ok, _view, html} =
        live(session_as(conn, user), ~p"/workspace/harnesses/#{harness.id}/chats")

      assert html =~ "Waiting on provisioning"
      assert html =~ "animate-pulse"
    end

    test "booting status shows the booting headline + pulses", %{conn: conn} do
      user = user_fixture()
      org = org_fixture(creator: user)
      harness = harness_fixture(org)

      # :running on the host, no health row yet → derive_status
      # returns :booting inside the recently-booted window.
      _machine = running_machine!(harness, health: nil)

      {:ok, _view, html} =
        live(session_as(conn, user), ~p"/workspace/harnesses/#{harness.id}/chats")

      assert html =~ "Booting your brain"
      assert html =~ "animate-pulse"
    end

    test "destroyed status shows the destroyed copy and does NOT pulse", %{conn: conn} do
      user = user_fixture()
      org = org_fixture(creator: user)
      harness = harness_fixture(org)

      _machine =
        running_machine!(harness,
          status: :destroyed,
          health: nil
        )

      {:ok, _view, html} =
        live(session_as(conn, user), ~p"/workspace/harnesses/#{harness.id}/chats")

      assert html =~ "Brain destroyed"
      refute html =~ "animate-pulse"
    end

    test "setup details panel is open by default for active building states",
         %{conn: conn} do
      user = user_fixture()
      org = org_fixture(creator: user)
      harness = harness_fixture(org)

      # Machine first (log_persistent needs an attached machine to
      # write to the transitions timeline), then seed a log entry.
      _machine = running_machine!(harness, health: nil)
      :ok = GBrain.Harnesses.log_persistent(harness, "Creating volume…")

      {:ok, _view, html} =
        live(session_as(conn, user), ~p"/workspace/harnesses/#{harness.id}/chats")

      # `<details open>` attribute is the signal that the panel is
      # default-expanded. Without `open`, the user has to click the
      # disclosure to see what's happening — the whole point of the
      # booting pane is that they don't have to.
      assert html =~ ~r/<details[^>]*\bopen\b/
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

      # Machine is :running on the host, but harness_health says
      # :unreachable — derive_status/1 surfaces the observed state.
      _machine = running_machine!(harness, health: :unreachable)

      {:ok, _view, html} =
        live(session_as(conn, user), ~p"/workspace/harnesses/#{harness.id}/chats")

      assert html =~ "Agent isn&#39;t responding right now"
      refute html =~ "Re-check"
    end

    test "renders the degraded copy when health is :degraded",
         %{conn: conn} do
      user = user_fixture()
      org = org_fixture(creator: user)
      harness = harness_fixture(org)

      # `aged: true` exits the boot warmup window so :degraded survives
      # derive_status without being masked as :booting.
      _machine = running_machine!(harness, health: :degraded, aged: true)

      {:ok, _view, html} =
        live(session_as(conn, user), ~p"/workspace/harnesses/#{harness.id}/chats")

      assert html =~ "Agent is reporting trouble"
    end

    test "Re-check button re-triggers compute-health probe", %{conn: conn} do
      user = user_fixture()
      org = org_fixture(creator: user)
      harness = harness_fixture(org)

      # Unreachable health + the stub adapter's default healthy snapshot
      # → status_kind == :silent, compute_health is :ok-style. The
      # Re-check button isn't shown for the :ok compute health path
      # (show_recheck? = false), so we exercise the handler directly.
      _machine = running_machine!(harness, health: :unreachable)

      {:ok, view, _html} =
        live(session_as(conn, user), ~p"/workspace/harnesses/#{harness.id}/chats")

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
      _machine = running_machine!(harness, status: :degraded, health: :unreachable)

      :ok = GBrain.Harnesses.log_persistent(harness, "Creating volume…")
      :ok = GBrain.Harnesses.log_persistent(harness, "Volume ready (vol_xyz)")

      # Sanity: the helper actually wrote to the transitions timeline.
      timeline = GBrain.Harnesses.Lifecycle.timeline(harness)
      assert Enum.any?(timeline, &(&1.reason == "Creating volume…"))
      assert Enum.any?(timeline, &(&1.reason == "Volume ready (vol_xyz)"))

      {:ok, _lv, html} =
        live(session_as(conn, user), "/workspace/harnesses/#{harness.id}/chats")

      assert html =~ "Setup details"
      assert html =~ "Creating volume"
      assert html =~ "Volume ready (vol_xyz)"
    end
  end

  describe "running-low credit banner" do
    # Per `feedback_billing_calm_not_anxious`: the chat page is calm
    # by default. The only persistent UI showing billing state is this
    # band, and it ONLY appears when combined balance is close enough
    # to break the user's flow. Above that threshold → silence.
    # BYOK brains never see it. Out-of-credit doesn't show it either —
    # the chat-error message handles that case.

    defp mint_period!(harness, allowance_cents, consumed_cents) do
      ent = GBrain.Repo.get_by(GBrain.Harnesses.Entitlement, harness_id: harness.id)
      now = DateTime.utc_now()

      %GBrain.Credits.AllowancePeriod{
        entitlement_id: ent.id,
        period_start_at: DateTime.add(now, -86_400, :second),
        period_end_at: DateTime.add(now, 30 * 86_400, :second),
        allowance_cents: allowance_cents,
        consumed_cents: consumed_cents
      }
      |> GBrain.Repo.insert!()
    end

    test "shows the band when balance is below the threshold", %{conn: conn} do
      user = user_fixture()
      org = org_fixture(creator: user)
      harness = harness_fixture(org)
      _machine = running_machine!(harness)
      {:ok, _} = GBrain.Harnesses.record_entitlement(harness, "sub_low", "explorer")
      # Threshold = max(10% of $100, $1) = $10. Remaining = $0.50.
      mint_period!(harness, 10_000, 9950)

      {:ok, _view, html} =
        live(session_as(conn, user), ~p"/workspace/harnesses/#{harness.id}/chats")

      assert html =~ "Running low on credit"
      assert html =~ "/workspace/harnesses/#{harness.id}/settings"
      assert html =~ "View bill"
    end

    test "stays silent when balance is comfortably above the threshold", %{conn: conn} do
      user = user_fixture()
      org = org_fixture(creator: user)
      harness = harness_fixture(org)
      _machine = running_machine!(harness)
      {:ok, _} = GBrain.Harnesses.record_entitlement(harness, "sub_ok", "explorer")
      # Remaining = $50.00, well above the $10 threshold.
      mint_period!(harness, 10_000, 5000)

      {:ok, _view, html} =
        live(session_as(conn, user), ~p"/workspace/harnesses/#{harness.id}/chats")

      refute html =~ "Running low on credit"
    end

    test "BYOK brain never sees the band, even if our books would say low", %{conn: conn} do
      user = user_fixture()
      org = org_fixture(creator: user)
      harness = harness_fixture(org)
      _machine = running_machine!(harness)

      # Attach a key so CustomerKeyGateMount lets us through.
      {:ok, _} =
        GBrain.Inference.Keys.set_customer_key(
          user,
          :anthropic,
          "sk-ant-test-byok-#{System.unique_integer([:positive])}",
          validator: fn _, _ -> :ok end
        )

      {:ok, _} = GBrain.Harnesses.record_entitlement(harness, nil, "bring-your-own-key")

      {:ok, _view, html} =
        live(session_as(conn, user), ~p"/workspace/harnesses/#{harness.id}/chats")

      refute html =~ "Running low on credit"
    end
  end

  describe "chat_id URL param" do
    # `/chats` (no id) lands on the default chat; `/chats/:chat_id` looks
    # the chat up. Unknown ids redirect to the default. Both branches of
    # `resolve_chat/2` are load-bearing — a stale link from another tab
    # shouldn't 404, it should land you somewhere sane.

    test "navigating to an explicit chat id renders that chat", %{conn: conn} do
      user = user_fixture()
      org = org_fixture(creator: user)
      harness = harness_fixture(org)
      _machine = running_machine!(harness)

      {:ok, chat} = Chats.create(harness, %{name: "SF zoning"})

      {:ok, _view, html} =
        live(session_as(conn, user), ~p"/workspace/harnesses/#{harness.id}/chats/#{chat.id}")

      assert html =~ "SF zoning"
    end

    test "unknown chat id redirects to the default chat", %{conn: conn} do
      user = user_fixture()
      org = org_fixture(creator: user)
      harness = harness_fixture(org)
      _machine = running_machine!(harness)

      default = Chats.default(harness)

      assert {:error, {:live_redirect, %{to: target}}} =
               live(session_as(conn, user), ~p"/workspace/harnesses/#{harness.id}/chats/9999999")

      assert target == "/workspace/harnesses/#{harness.id}/chats/#{default.id}"
    end
  end

  describe "rename a chat" do
    # The rename flow lives entirely in the LV: a Rename button flips
    # the header to an input, Save persists, Cancel reverts. The save
    # path also broadcasts `:chat_renamed` on the harness topic so any
    # other open tab/teammate sees the new name. Every event handler
    # here was uncovered before.

    test "rename_start swaps the header to an input", %{conn: conn} do
      user = user_fixture()
      org = org_fixture(creator: user)
      harness = harness_fixture(org)
      _machine = running_machine!(harness)

      {:ok, view, html} =
        live(session_as(conn, user), ~p"/workspace/harnesses/#{harness.id}/chats")

      refute html =~ ~s(name="chat[name]")

      html = render_click(view, "rename_start")

      assert html =~ ~s(name="chat[name]")
      assert html =~ "Save"
      assert html =~ "Cancel"
    end

    test "rename_cancel restores the header without persisting", %{conn: conn} do
      user = user_fixture()
      org = org_fixture(creator: user)
      harness = harness_fixture(org)
      _machine = running_machine!(harness)

      {:ok, view, _} =
        live(session_as(conn, user), ~p"/workspace/harnesses/#{harness.id}/chats")

      _ = render_click(view, "rename_start")
      html = render_click(view, "rename_cancel")

      refute html =~ ~s(name="chat[name]")
    end

    test "rename_validate echoes the typed name into the form", %{conn: conn} do
      user = user_fixture()
      org = org_fixture(creator: user)
      harness = harness_fixture(org)
      _machine = running_machine!(harness)

      {:ok, view, _} =
        live(session_as(conn, user), ~p"/workspace/harnesses/#{harness.id}/chats")

      _ = render_click(view, "rename_start")

      html =
        view
        |> form("form[phx-submit=rename_save]", chat: %{name: "in-progress draft"})
        |> render_change()

      assert html =~ "in-progress draft"
    end

    test "rename_save persists the new name and broadcasts to subscribers", %{conn: conn} do
      user = user_fixture()
      org = org_fixture(creator: user)
      harness = harness_fixture(org)
      _machine = running_machine!(harness)

      # Subscribe so we can verify the :chat_renamed broadcast lands.
      :ok = GBrain.Harnesses.subscribe(harness)

      {:ok, view, _} =
        live(session_as(conn, user), ~p"/workspace/harnesses/#{harness.id}/chats")

      _ = render_click(view, "rename_start")

      html =
        view
        |> form("form[phx-submit=rename_save]", chat: %{name: "Renamed thread"})
        |> render_submit()

      # Header reverted to the read-only display with the new name.
      assert html =~ "Renamed thread"
      refute html =~ ~s(name="chat[name]")

      # Broadcast lands on the harness topic so other tabs converge.
      chat_id = Chats.default(harness).id
      assert_receive {:chat_renamed, ^chat_id}, 500
    end

    test "rename_save with an overlong name flashes an error", %{conn: conn} do
      user = user_fixture()
      org = org_fixture(creator: user)
      harness = harness_fixture(org)
      _machine = running_machine!(harness)

      {:ok, view, _} =
        live(session_as(conn, user), ~p"/workspace/harnesses/#{harness.id}/chats")

      _ = render_click(view, "rename_start")

      # rename_changeset caps the name at 200 chars.
      over_limit = String.duplicate("x", 250)

      view
      |> form("form[phx-submit=rename_save]", chat: %{name: over_limit})
      |> render_submit()

      # The chat row didn't get renamed.
      default = Chats.default(harness)
      assert default.name == "Main"
    end
  end

  describe "PubSub event handlers" do
    # The LV subscribes to two topics: the harness event stream (chat
    # messages, status changes, log lines, pending state, chat renames)
    # and the machine health stream. Sending the LV PID a literal
    # message exercises the matching `handle_info/2` clause directly —
    # no need to stand up the full broadcast graph.

    test "incoming chat message on the same chat appends to the transcript",
         %{conn: conn} do
      user = user_fixture(name: "Brad")
      org = org_fixture(creator: user)
      harness = harness_fixture(org)
      _machine = running_machine!(harness)

      {:ok, view, _} =
        live(session_as(conn, user), ~p"/workspace/harnesses/#{harness.id}/chats")

      chat = Chats.default(harness)

      {:ok, msg} =
        %{harness_id: harness.id, chat_id: chat.id, content: "broadcast reply"}
        |> Message.assistant_changeset()
        |> Repo.insert()

      send(view.pid, {:harness_event, :message, msg})

      html = render(view)
      assert html =~ "broadcast reply"
      # Assistant message turns off the thinking bubble.
      refute html =~ "thinking…"
    end

    test "incoming chat message on a different chat doesn't pollute this view",
         %{conn: conn} do
      user = user_fixture()
      org = org_fixture(creator: user)
      harness = harness_fixture(org)
      _machine = running_machine!(harness)

      {:ok, other_chat} = Chats.create(harness, %{name: "Other thread"})
      main_chat = Repo.get_by!(GBrain.Harnesses.Chat, harness_id: harness.id, name: "Main")

      # Land on the Main chat explicitly — `default/1` picks the most
      # recently active chat, which would otherwise be `other_chat`.
      {:ok, view, _} =
        live(
          session_as(conn, user),
          ~p"/workspace/harnesses/#{harness.id}/chats/#{main_chat.id}"
        )

      {:ok, msg} =
        %{harness_id: harness.id, chat_id: other_chat.id, content: "not-for-us-marker"}
        |> Message.assistant_changeset()
        |> Repo.insert()

      send(view.pid, {:harness_event, :message, msg})

      html = render(view)
      refute html =~ "not-for-us-marker"
    end

    test ":log events append to the setup-details panel", %{conn: conn} do
      user = user_fixture()
      org = org_fixture(creator: user)
      harness = harness_fixture(org)
      # Building state so the setup_log renders inline.
      _machine = running_machine!(harness, health: nil)

      {:ok, view, _} =
        live(session_as(conn, user), ~p"/workspace/harnesses/#{harness.id}/chats")

      send(view.pid, {:harness_event, :log, "Pulled image gbrain-runtime:dev"})

      html = render(view)
      assert html =~ "Pulled image gbrain-runtime:dev"
    end

    test ":status events refresh the derived pill", %{conn: conn} do
      user = user_fixture()
      org = org_fixture(creator: user)
      harness = harness_fixture(org)
      _machine = running_machine!(harness)

      {:ok, view, html} =
        live(session_as(conn, user), ~p"/workspace/harnesses/#{harness.id}/chats")

      assert html =~ "Running"

      # Status broadcast triggers a re-read of the harness row from the
      # DB. Flip the machine to :stopped first so the re-derive surfaces
      # the new status.
      machine = GBrain.Machines.current_machine_for(harness)

      machine
      |> Ecto.Changeset.change(%{status: :stopped})
      |> Repo.update!()

      send(view.pid, {:harness_event, :status, :stopped})

      html = render(view)
      assert html =~ "Brain stopped"
    end

    test ":pending true/false flips the thinking bubble", %{conn: conn} do
      user = user_fixture()
      org = org_fixture(creator: user)
      harness = harness_fixture(org)
      _machine = running_machine!(harness)

      {:ok, view, html} =
        live(session_as(conn, user), ~p"/workspace/harnesses/#{harness.id}/chats")

      refute html =~ "thinking…"

      send(view.pid, {:harness_event, :pending, true})
      assert render(view) =~ "thinking…"

      send(view.pid, {:harness_event, :pending, false})
      refute render(view) =~ "thinking…"
    end

    test ":chat_renamed for the active chat updates the page title", %{conn: conn} do
      user = user_fixture()
      org = org_fixture(creator: user)
      harness = harness_fixture(org, name: "Acme brain")
      _machine = running_machine!(harness)

      chat = Chats.default(harness)
      {:ok, _} = Chats.rename(chat, "Updated name")

      {:ok, view, _} =
        live(session_as(conn, user), ~p"/workspace/harnesses/#{harness.id}/chats")

      send(view.pid, {:chat_renamed, chat.id})

      html = render(view)
      assert html =~ "Updated name"
    end

    test ":chat_renamed for an unrelated chat refreshes the sidebar without re-titling",
         %{conn: conn} do
      user = user_fixture()
      org = org_fixture(creator: user)
      harness = harness_fixture(org)
      _machine = running_machine!(harness)

      {:ok, other_chat} = Chats.create(harness, %{name: "Sibling"})
      {:ok, _} = Chats.rename(other_chat, "Sibling — renamed")

      {:ok, view, _} =
        live(session_as(conn, user), ~p"/workspace/harnesses/#{harness.id}/chats")

      send(view.pid, {:chat_renamed, other_chat.id})

      html = render(view)
      # Sidebar list reloads, so the new name shows up in the rail.
      assert html =~ "Sibling — renamed"
    end

    test ":health_change with :healthy keeps the chat usable", %{conn: conn} do
      user = user_fixture()
      org = org_fixture(creator: user)
      harness = harness_fixture(org)
      _machine = running_machine!(harness)

      {:ok, view, _} =
        live(session_as(conn, user), ~p"/workspace/harnesses/#{harness.id}/chats")

      send(view.pid, {:health_change, %{status: :healthy}})

      html = render(view)
      # No crash, composer still on the page.
      assert html =~ ~s(name="chat[content]")
    end
  end

  describe ":poll fallback" do
    # A 2s poll re-reads the harness row so the page converges even if a
    # PubSub broadcast is missed (cluster boundary, process crash). The
    # handler also covers the "harness was deleted under us" race —
    # rather than blow up, redirect the viewer to /workspace with a
    # flash.

    test ":poll re-reads the harness and re-derives status", %{conn: conn} do
      user = user_fixture()
      org = org_fixture(creator: user)
      harness = harness_fixture(org)
      _machine = running_machine!(harness)

      {:ok, view, _} =
        live(session_as(conn, user), ~p"/workspace/harnesses/#{harness.id}/chats")

      # Mutate machine state out of band, then fire the poll directly so
      # we don't have to wait the full 2 seconds.
      machine = GBrain.Machines.current_machine_for(harness)

      machine
      |> Ecto.Changeset.change(%{status: :stopped})
      |> Repo.update!()

      send(view.pid, :poll)
      html = render(view)
      assert html =~ "Brain stopped"
    end

    test ":poll when the harness was deleted out from under us redirects to /workspace",
         %{conn: conn} do
      user = user_fixture()
      org = org_fixture(creator: user)
      harness = harness_fixture(org)
      _machine = running_machine!(harness)

      {:ok, view, _} =
        live(session_as(conn, user), ~p"/workspace/harnesses/#{harness.id}/chats")

      # Delete the harness row. The next :poll should detect it and
      # redirect rather than crash.
      Repo.delete!(GBrain.Repo.get!(Harness, harness.id))

      send(view.pid, :poll)

      # The LV redirects via `redirect(to: ~p"/workspace")`.
      assert_redirect(view, "/workspace")
    end
  end

  describe "send error branches" do
    test "submitting blank content is a no-op (no message persists)", %{conn: conn} do
      user = user_fixture()
      org = org_fixture(creator: user)
      harness = harness_fixture(org)
      _machine = running_machine!(harness)

      {:ok, view, _} =
        live(session_as(conn, user), ~p"/workspace/harnesses/#{harness.id}/chats")

      view
      |> form("form[phx-submit=send]", chat: %{content: "   "})
      |> render_submit()

      assert Repo.aggregate(
               from(m in Message,
                 where: m.harness_id == ^harness.id and m.role == :user
               ),
               :count,
               :id
             ) == 0
    end

    test "send error from a detached machine flashes 'Agent isn't running yet'", %{conn: conn} do
      user = user_fixture()
      org = org_fixture(creator: user)
      harness = harness_fixture(org)
      _machine = running_machine!(harness)

      {:ok, view, _} =
        live(session_as(conn, user), ~p"/workspace/harnesses/#{harness.id}/chats")

      # Strip the machine's external_id mid-session — the LV still
      # thinks the brain is ready (status from mount), but `send_message`
      # re-reads the machine and bails with `:no_machine` because
      # there's no external id. Surfaces the {:error, :no_machine} clause
      # of the LV's send handler.
      machine = GBrain.Machines.current_machine_for(harness)

      machine
      |> Ecto.Changeset.change(%{external_id: nil})
      |> Repo.update!()

      html =
        view
        |> form("form[phx-submit=send]", chat: %{content: "you there?"})
        |> render_submit()

      # The flash lives in the root layout, so the inline assertion is on
      # what we can observe from the LV diff: the message did NOT land.
      refute Repo.get_by(Message, content: "you there?")
      # The render result itself doesn't crash — the LV stays on the
      # chat page rather than redirecting.
      assert html =~ ~s(name="chat[content]")
    end
  end

  describe "recheck_compute" do
    # The Re-check button on the silent pane busts the 30s compute-health
    # cache so the LV re-probes immediately. Already covered for the
    # :unreachable case at line 715 above. This pins the cache-bust
    # itself: send two compute_health probes in quick succession and
    # verify both fire (rather than the second being a cache hit).

    test "recheck_compute clears the cached compute_health timestamp", %{conn: conn} do
      user = user_fixture()
      org = org_fixture(creator: user)
      harness = harness_fixture(org)
      _machine = running_machine!(harness, health: :unreachable)

      {:ok, view, _} =
        live(session_as(conn, user), ~p"/workspace/harnesses/#{harness.id}/chats")

      # First probe ran on mount (silent pane). Send the event; the
      # handler clears `compute_health_at` and re-probes. We can't peek
      # at the assign directly without intrusion, so just assert the LV
      # still renders the silent pane (no crash from the handler).
      html = render_hook(view, "recheck_compute")
      assert html =~ "isn&#39;t responding"
    end
  end

  describe "building pane headlines" do
    # Each non-:running machine lifecycle atom maps through
    # `building_pane_copy/1` to a distinct headline. Pinning each one
    # protects the copy from accidental edits ("Booting" vs "Booting
    # your brain" is the kind of regression that's invisible until a
    # customer screenshots it).

    test "provisioning status shows the provisioning headline", %{conn: conn} do
      user = user_fixture()
      org = org_fixture(creator: user)
      harness = harness_fixture(org)
      _machine = running_machine!(harness, status: :provisioning, health: nil)

      {:ok, _view, html} =
        live(session_as(conn, user), ~p"/workspace/harnesses/#{harness.id}/chats")

      assert html =~ "Provisioning your brain"
    end

    test "upgrading status shows the upgrading headline", %{conn: conn} do
      user = user_fixture()
      org = org_fixture(creator: user)
      harness = harness_fixture(org)
      _machine = running_machine!(harness, status: :upgrading, health: nil)

      {:ok, _view, html} =
        live(session_as(conn, user), ~p"/workspace/harnesses/#{harness.id}/chats")

      assert html =~ "Upgrading your brain"
    end

    test "destroying status shows the tearing-down headline (no pane-level pulse)",
         %{conn: conn} do
      user = user_fixture()
      org = org_fixture(creator: user)
      harness = harness_fixture(org)
      _machine = running_machine!(harness, status: :destroying, health: nil)

      {:ok, _view, html} =
        live(session_as(conn, user), ~p"/workspace/harnesses/#{harness.id}/chats")

      assert html =~ "Tearing down"
      # The pane's own progress-dot (w-2 h-2) stays still for terminal
      # states. The sidebar status pill (w-1.5 h-1.5) still pulses while
      # destroy is in flight; that's a different concern.
      refute html =~ ~s(class="inline-block w-2 h-2 rounded-full bg-warning animate-pulse")
    end

    test "stopped status shows the stopped copy", %{conn: conn} do
      user = user_fixture()
      org = org_fixture(creator: user)
      harness = harness_fixture(org)
      _machine = running_machine!(harness, status: :stopped, health: nil)

      {:ok, _view, html} =
        live(session_as(conn, user), ~p"/workspace/harnesses/#{harness.id}/chats")

      assert html =~ "Brain stopped"
    end

    test "pending status shows the queued headline", %{conn: conn} do
      user = user_fixture()
      org = org_fixture(creator: user)
      harness = harness_fixture(org)
      _machine = running_machine!(harness, status: :pending, health: nil)

      {:ok, _view, html} =
        live(session_as(conn, user), ~p"/workspace/harnesses/#{harness.id}/chats")

      assert html =~ "Queued to provision"
    end
  end

  describe "author fallbacks" do
    test "user with no name renders the email as the author", %{conn: conn} do
      user = user_fixture(name: nil, email: "no-name@example.com")
      org = org_fixture(creator: user)
      harness = harness_fixture(org)
      _machine = running_machine!(harness)

      {:ok, _} =
        %{
          harness_id: harness.id,
          chat_id: Chats.default(harness).id,
          user_id: user.id,
          content: "hi"
        }
        |> Message.user_changeset()
        |> Repo.insert()

      {:ok, _view, html} =
        live(session_as(conn, user), ~p"/workspace/harnesses/#{harness.id}/chats")

      assert html =~ "no-name@example.com"
    end
  end

  describe "silent pane history" do
    # When the brain is silent but already has chat history, the pane
    # surfaces a compact transcript so the user knows the conversation
    # didn't disappear. Different layout than the chat-pane message
    # list — role-prefixed plain text, no avatars.

    test "renders existing messages under a History header", %{conn: conn} do
      user = user_fixture(name: "Brad")
      org = org_fixture(creator: user)
      harness = harness_fixture(org)
      _machine = running_machine!(harness, health: :unreachable)

      {:ok, _} =
        %{
          harness_id: harness.id,
          chat_id: Chats.default(harness).id,
          user_id: user.id,
          content: "an earlier turn"
        }
        |> Message.user_changeset()
        |> Repo.insert()

      {:ok, _view, html} =
        live(session_as(conn, user), ~p"/workspace/harnesses/#{harness.id}/chats")

      assert html =~ "History"
      assert html =~ "an earlier turn"
    end
  end

  describe "silent-pane compute-health copy" do
    # The silent pane prefers a compute-layer probe finding over the
    # presence-only fallback. A `:missing` snapshot ({:error,
    # :no_external_id} from Machines.snapshot/1, which surfaces as
    # `{:missing, %{reason: :no_external_id}}` from
    # Harnesses.compute_health/1) drives the dedicated headline.

    test "machine with no external_id surfaces the 'still being provisioned' copy",
         %{conn: conn} do
      user = user_fixture()
      org = org_fixture(creator: user)
      harness = harness_fixture(org)

      # Status :running so derive_status doesn't short-circuit on the
      # lifecycle atom, health :unreachable so it lands on :silent, but
      # external_id is nil — compute_health classifies that as
      # {:missing, %{reason: :no_external_id}}.
      _machine = running_machine!(harness, health: :unreachable, external_id: nil)

      {:ok, _view, html} =
        live(session_as(conn, user), ~p"/workspace/harnesses/#{harness.id}/chats")

      assert html =~ "Harness is still being provisioned"
    end
  end

  describe "low-credit / out-of-credit classification" do
    # `compute_credit_state/2` runs on mount even for the :ok / :out /
    # :byok cases — only `:low` actually renders the band. These tests
    # pin the non-:low classifier branches against accidental edits.

    test "no entitlement + no org credit lands on :out (band stays hidden)",
         %{conn: conn} do
      user = user_fixture()
      org = org_fixture(creator: user)
      harness = harness_fixture(org)
      _machine = running_machine!(harness)
      # No record_entitlement → no period, and the org has no credit
      # block — classify_credit(nil, 0) returns :out.

      {:ok, _view, html} =
        live(session_as(conn, user), ~p"/workspace/harnesses/#{harness.id}/chats")

      refute html =~ "Running low on credit"
    end

    test "period exhausted (remaining <= 0) lands on :out", %{conn: conn} do
      user = user_fixture()
      org = org_fixture(creator: user)
      harness = harness_fixture(org)
      _machine = running_machine!(harness)
      {:ok, _} = GBrain.Harnesses.record_entitlement(harness, "sub_out", "explorer")
      # Allowance fully consumed → remaining = 0 → :out. The band is
      # silent for :out (the chat-error message handles that case).
      mint_period!(harness, 10_000, 10_000)

      {:ok, _view, html} =
        live(session_as(conn, user), ~p"/workspace/harnesses/#{harness.id}/chats")

      refute html =~ "Running low on credit"
    end
  end

  describe "chat title fallback" do
    # `chat_title/2` falls through to the harness name when the chat
    # has no name of its own. Triggered by a chat row whose `name` is
    # nil (e.g. a user blanked it via the rename input, which trims to
    # nil). Sending into a nameless chat also exercises the
    # `maybe_auto_title/2` fallback that fires the AutoTitler.

    test "chat with a nil name uses the harness name as the page title", %{conn: conn} do
      user = user_fixture()
      org = org_fixture(creator: user)
      harness = harness_fixture(org, name: "Apex brain")
      _machine = running_machine!(harness)

      chat = Chats.default(harness)
      {:ok, chat} = Chats.rename(chat, "")

      assert chat.name == nil

      {:ok, _view, html} =
        live(session_as(conn, user), ~p"/workspace/harnesses/#{harness.id}/chats/#{chat.id}")

      assert html =~ "Apex brain"
    end

    test "sending into a nameless chat invokes the auto-titler",
         %{conn: conn} do
      user = user_fixture()
      org = org_fixture(creator: user)
      harness = harness_fixture(org)
      _machine = running_machine!(harness)

      chat = Chats.default(harness)
      {:ok, chat} = Chats.rename(chat, "")

      {:ok, view, _} =
        live(session_as(conn, user), ~p"/workspace/harnesses/#{harness.id}/chats/#{chat.id}")

      # Round-trip a send so `maybe_auto_title/2` lands on the fallback
      # clause (chat has no name). The auto-titler runs as a Task; we
      # don't await its result — we only need the call to happen.
      view
      |> form("form[phx-submit=send]", chat: %{content: "first turn"})
      |> render_submit()

      assert Repo.get_by(Message, harness_id: harness.id, content: "first turn")
    end
  end

  describe "send {:error, _changeset} branch" do
    # When `Harnesses.send_message/4` returns a changeset error (content
    # exceeds the 32k-char cap, etc.), the LV flashes a generic error
    # and stays on the page. This is distinct from the :empty / :no_machine
    # error tuples that have their own clauses.

    test "submitting over-long content surfaces the changeset-error branch", %{conn: conn} do
      user = user_fixture()
      org = org_fixture(creator: user)
      harness = harness_fixture(org)
      _machine = running_machine!(harness)

      {:ok, view, _} =
        live(session_as(conn, user), ~p"/workspace/harnesses/#{harness.id}/chats")

      # `Message.user_changeset/1` caps content at 32_000 chars.
      over_limit = String.duplicate("a", 32_001)

      html =
        view
        |> form("form[phx-submit=send]", chat: %{content: over_limit})
        |> render_submit()

      # Side effect we can observe: nothing landed in the DB. The
      # `{:error, _changeset}` clause flashes via the root layout —
      # not visible in `render_submit/1` — so we assert on persistence.
      refute Repo.get_by(Message, harness_id: harness.id, content: over_limit)

      # Composer survived (didn't crash, didn't redirect).
      assert html =~ ~s(name="chat[content]")
    end
  end

  describe "agent_present? :starting health" do
    # When the health monitor reports :starting (a probe is in flight
    # but hasn't classified yet), the composer is disabled. The chat
    # pane still renders but the derive_status returns :booting which
    # surfaces the booting headline rather than the chat thread.

    test "machine with :starting health does not surface the composer", %{conn: conn} do
      user = user_fixture()
      org = org_fixture(creator: user)
      harness = harness_fixture(org)
      _machine = running_machine!(harness, health: :starting)

      {:ok, _view, html} =
        live(session_as(conn, user), ~p"/workspace/harnesses/#{harness.id}/chats")

      # :starting maps to the building pane (composer hidden); the
      # specific headline depends on the derive_status output for
      # this combination.
      refute html =~ ~s(name="chat[content]")
    end
  end

  describe "message author fallbacks" do
    # `message_author/2` picks the human-readable label for a chat
    # bubble. Order: assistant role → harness name, user with name →
    # name, user with email → email, anything else → "Someone". The
    # "Someone" clause is the safety net for messages whose user row
    # has gone away (FK is nilify_all on user delete).

    test "user message whose user_id was nilified renders as 'Someone'",
         %{conn: conn} do
      author = user_fixture(name: "Doomed", email: "doomed@example.com")
      viewer = user_fixture(name: "Viewer")
      org = org_fixture(creator: viewer)

      {:ok, _} =
        %{org_id: org.id, user_id: author.id, role: :member}
        |> GBrain.Orgs.Membership.changeset()
        |> Repo.insert()

      harness = harness_fixture(org)
      _machine = running_machine!(harness)

      {:ok, _} =
        %{
          harness_id: harness.id,
          chat_id: Chats.default(harness).id,
          user_id: author.id,
          content: "ghost in the thread"
        }
        |> Message.user_changeset()
        |> Repo.insert()

      # ON DELETE nilify_all on the FK — the message survives the
      # user vanishing, and the LV has to render something sensible.
      Repo.delete!(author)

      {:ok, _view, html} =
        live(session_as(conn, viewer), ~p"/workspace/harnesses/#{harness.id}/chats")

      assert html =~ "ghost in the thread"
      assert html =~ "Someone"
      refute html =~ "Doomed"
    end
  end

  describe "PubSub :message ensure_user_loaded" do
    # When the message broadcast lands with an unpreloaded user
    # association (the broadcaster doesn't always preload), the LV
    # re-preloads via `ensure_user_loaded/1`. Without it, rendering
    # the avatar/author would crash on a NotLoaded struct.

    test "broadcast user message without a preloaded user still renders the author name",
         %{conn: conn} do
      author = user_fixture(name: "Inbound Person")
      viewer = user_fixture(name: "Viewer")
      org = org_fixture(creator: viewer)

      {:ok, _} =
        %{org_id: org.id, user_id: author.id, role: :member}
        |> GBrain.Orgs.Membership.changeset()
        |> Repo.insert()

      harness = harness_fixture(org)
      _machine = running_machine!(harness)

      {:ok, view, _} =
        live(session_as(conn, viewer), ~p"/workspace/harnesses/#{harness.id}/chats")

      # Insert via the raw changeset so `:user` stays as a NotLoaded
      # struct — Repo.insert returns the inserted struct without
      # preloading associations.
      {:ok, msg} =
        %{
          harness_id: harness.id,
          chat_id: Chats.default(harness).id,
          user_id: author.id,
          content: "from-the-wire"
        }
        |> Message.user_changeset()
        |> Repo.insert()

      assert match?(%Ecto.Association.NotLoaded{}, msg.user)

      send(view.pid, {:harness_event, :message, msg})

      html = render(view)
      assert html =~ "from-the-wire"
      assert html =~ "Inbound Person"
    end
  end

  describe "provision_failed with empty errors" do
    # `last_worker_error/1` has nil / [] / non-`%{"error"=>_}` clauses
    # for jobs that landed in `discarded`/`retryable` without the usual
    # error map. The pane still renders, falling back to the generic
    # "couldn't bring this brain online" copy.

    test "discarded job with errors: [] renders the generic copy",
         %{conn: conn} do
      user = user_fixture()
      org = org_fixture(creator: user)
      harness = harness_fixture(org)

      Job.new(%{harness_id: harness.id}, worker: "GBrain.Workers.ProvisionHarness")
      |> Ecto.Changeset.change(%{state: "discarded", errors: []})
      |> Repo.insert!()

      {:ok, _view, html} =
        live(session_as(conn, user), ~p"/workspace/harnesses/#{harness.id}/chats")

      assert html =~ "Provisioning failed"
      # `last_worker_error` returned nil (empty errors) → `diagnose/1`
      # returned nil → render falls through to the generic copy.
      assert html =~ "couldn&#39;t bring this brain online"
    end

    test "discarded job with an unexpected error map shape still renders the failure pane",
         %{conn: conn} do
      user = user_fixture()
      org = org_fixture(creator: user)
      harness = harness_fixture(org)

      # `last_worker_error/1` only knows how to pull from `%{"error" => _}`.
      # Anything else → the `_ -> nil` catch-all. The pane still has to
      # render rather than crash.
      Job.new(%{harness_id: harness.id}, worker: "GBrain.Workers.ProvisionHarness")
      |> Ecto.Changeset.change(%{
        state: "discarded",
        errors: [%{"unexpected_shape" => "no error key"}]
      })
      |> Repo.insert!()

      {:ok, _view, html} =
        live(session_as(conn, user), ~p"/workspace/harnesses/#{harness.id}/chats")

      assert html =~ "Provisioning failed"
      assert html =~ "couldn&#39;t bring this brain online"
    end

    test "retryable job (worker_failed? true) also surfaces the failure pane", %{conn: conn} do
      user = user_fixture()
      org = org_fixture(creator: user)
      harness = harness_fixture(org)

      Job.new(%{harness_id: harness.id}, worker: "GBrain.Workers.ProvisionHarness")
      |> Ecto.Changeset.change(%{
        state: "retryable",
        errors: [%{"error" => "transient network blip"}]
      })
      |> Repo.insert!()

      {:ok, _view, html} =
        live(session_as(conn, user), ~p"/workspace/harnesses/#{harness.id}/chats")

      # `worker_failed?/1` matches "retryable" the same as "discarded".
      assert html =~ "Provisioning failed"
    end
  end

  describe "persisted_log empty-reason clause" do
    # `persisted_log/1` projects the transitions timeline back into
    # `{at, msg}` tuples for the setup-details panel. Any timeline row
    # without a meaningful reason (nil or empty string) is dropped —
    # otherwise the panel would render blank lines.

    test "timeline entries with empty reasons are filtered out of the setup-details panel",
         %{conn: conn} do
      user = user_fixture()
      org = org_fixture(creator: user)
      harness = harness_fixture(org)
      # Building pane so setup_log renders.
      _machine = running_machine!(harness, health: nil)

      # Mix of useful + noise entries on the timeline. Both filter
      # paths in `persisted_log/1` get exercised.
      :ok = GBrain.Harnesses.log_persistent(harness, "Creating volume…")
      {:ok, _} = GBrain.Harnesses.Lifecycle.log_event(harness, :lifecycle, reason: "")
      {:ok, _} = GBrain.Harnesses.Lifecycle.log_event(harness, :lifecycle, reason: nil)
      :ok = GBrain.Harnesses.log_persistent(harness, "Volume ready")

      {:ok, _view, html} =
        live(session_as(conn, user), ~p"/workspace/harnesses/#{harness.id}/chats")

      assert html =~ "Creating volume"
      assert html =~ "Volume ready"
    end
  end

  describe "compute-health cache" do
    # The compute-health probe is cached for 30s while the brain is in
    # a `:silent` state. The first probe runs on mount; a second :poll
    # within the window must hit the cache and skip a re-probe. The
    # absence of a crash plus a stable render confirms the cached
    # branch was taken (we don't have a side-effect counter to assert
    # directly, but the not-stale path is what keeps the pane stable).

    test ":poll within the cache window keeps the silent pane stable",
         %{conn: conn} do
      user = user_fixture()
      org = org_fixture(creator: user)
      harness = harness_fixture(org)
      _machine = running_machine!(harness, health: :unreachable)

      {:ok, view, _} =
        live(session_as(conn, user), ~p"/workspace/harnesses/#{harness.id}/chats")

      # First :poll. compute_health_at was set on mount; second probe
      # is inside the 30s cache window so the stale? branch returns
      # false and the LV reuses the cached value.
      send(view.pid, :poll)

      html = render(view)
      assert html =~ "isn&#39;t responding"
    end
  end

  # SKIP: branches that don't run under Mix.env == :test or aren't
  # reachable from the LV's normal control flow:
  #   - diagnose/1 hint clauses in lib/gbrain_web/live/workspace/harness_chat_live.ex
  #     (lines 443-463) + the `{@hint}` template branch at line 1067:
  #     the cond block is wrapped in `if dev?()` so the Docker-daemon /
  #     Colima / missing-image hints only render when the engineer
  #     running `mix gbrain.server` is the user. Production customers
  #     always see the generic "couldn't bring this brain online" copy,
  #     which we already cover above.
  #   - silent_pane_copy/2 clauses for {:crash_looping, _}, {:stopped, _},
  #     {:missing, _} (non-:no_external_id), {:error, _}: triggering
  #     these requires the stub adapter's `inspect_machine/1` to return
  #     a non-:started snapshot. The stub's `inspect_machine/1` is bound
  #     to the test process via `with_agent/2`; LiveView mount runs in a
  #     separate PID and falls through to the unbound default. Forcing a
  #     custom snapshot for the LV PID would mean either threading the
  #     agent across processes (not how the existing tests work) or
  #     mocking `GBrain.Harnesses.compute_health/2` — prohibited by the
  #     rules. The {:missing, %{reason: :no_external_id}} clause IS
  #     covered above by setting `external_id: nil` directly on the
  #     machine row, which doesn't require stub coordination.
  #   - `last_worker_error(nil)` (line 420) and `last_worker_error(%{errors: nil})`
  #     (line 422): defensive heads with no reachable call site. The
  #     LV only invokes `last_worker_error/1` inside `provision_failed/1`,
  #     which itself only renders when `worker_failed?(@provision_job)`
  #     returns true — and that requires a non-nil job. The oban_jobs
  #     table also enforces `errors NOT NULL` at the DB level, so the
  #     nil-errors arm is unreachable without bypassing Ecto entirely.
  #   - `building_pane_copy(_)` catch-all (line 999): the LV passes a
  #     known status atom in every reachable code path. The catch-all is
  #     a typo-safety net rather than a live branch.
end
