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
    Phoenix.ConnTest.init_test_session(conn, %{user_id: user.id})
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

    test "thread container has the ChatScroll hook for sticky-bottom behavior",
         %{conn: conn} do
      user = user_fixture()
      org = org_fixture(creator: user)
      harness = harness_fixture(org)
      _machine = running_machine!(harness)

      {:ok, _view, html} =
        live(session_as(conn, user), ~p"/workspace/harnesses/#{harness.id}/chats")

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

      assert html =~ "Running low on inference credit"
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

      refute html =~ "Running low on inference credit"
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

      refute html =~ "Running low on inference credit"
    end
  end
end
