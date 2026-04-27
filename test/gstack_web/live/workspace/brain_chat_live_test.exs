defmodule GStackWeb.Workspace.BrainChatLiveTest do
  use GStackWeb.ConnCase, async: true

  import Phoenix.LiveViewTest
  import GStack.TestHelpers

  alias GStack.Brains.Machine
  alias GStack.OpenClaw.Message
  alias GStack.Repo

  defp session_as(conn, user) do
    Phoenix.ConnTest.init_test_session(conn, %{user_id: user.id})
  end

  # Insert a running machine for the brain. status :running + external_id set
  # mirrors what `Brains.provision/1` produces after a successful adapter call.
  defp running_machine!(brain, attrs \\ []) do
    attrs =
      Keyword.merge(
        [adapter: :docker, status: :running, external_id: "gbrain-b#{brain.id}"],
        attrs
      )

    %Machine{
      brain_id: brain.id,
      adapter: attrs[:adapter],
      status: attrs[:status],
      external_id: attrs[:external_id]
    }
    |> Repo.insert!()
  end

  test "renders the brain name in the sidebar for a member", %{conn: conn} do
    user = user_fixture()
    org = org_fixture(creator: user, name: "Acme Inc")
    brain = brain_fixture(org, name: "Brad's brain")

    {:ok, _view, html} = live(session_as(conn, user), ~p"/workspace/brains/#{brain.id}/chat")
    assert html =~ "Brad&#39;s brain"
  end

  test "shows 'Not yet provisioned' when no machine exists", %{conn: conn} do
    user = user_fixture()
    org = org_fixture(creator: user)
    brain = brain_fixture(org)

    {:ok, _view, html} = live(session_as(conn, user), ~p"/workspace/brains/#{brain.id}/chat")
    assert html =~ "Not yet provisioned"
  end

  test "non-member is redirected", %{conn: conn} do
    other = user_fixture()
    org = org_fixture()
    brain = brain_fixture(org)

    assert {:error, {:redirect, %{to: "/workspace"}}} =
             live(session_as(conn, other), ~p"/workspace/brains/#{brain.id}/chat")
  end

  test "missing brain redirects to workspace", %{conn: conn} do
    user = user_fixture()

    assert {:error, {:redirect, %{to: "/workspace"}}} =
             live(session_as(conn, user), ~p"/workspace/brains/9999999/chat")
  end

  test "anonymous visit redirects home", %{conn: conn} do
    org = org_fixture()
    brain = brain_fixture(org)

    assert {:error, {:redirect, %{to: "/"}}} =
             live(conn, ~p"/workspace/brains/#{brain.id}/chat")
  end

  describe "chat (running brain)" do
    test "shows the chat form when the brain is running", %{conn: conn} do
      user = user_fixture()
      org = org_fixture(creator: user)
      brain = brain_fixture(org)
      _machine = running_machine!(brain)

      {:ok, _view, html} = live(session_as(conn, user), ~p"/workspace/brains/#{brain.id}/chat")

      assert html =~ "No messages yet"
      assert html =~ ~s(name="chat[content]")
      assert html =~ "Send"
    end

    test "submitting the form persists the user message and shows it inline", %{conn: conn} do
      user = user_fixture(name: "Brad")
      org = org_fixture(creator: user)
      brain = brain_fixture(org)
      _machine = running_machine!(brain)

      {:ok, view, _html} = live(session_as(conn, user), ~p"/workspace/brains/#{brain.id}/chat")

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
               Repo.get_by(Message, brain_id: brain.id, role: :user, content: "Hello brain")

      assert uid == user.id
    end

    test "renders existing messages on mount", %{conn: conn} do
      user = user_fixture(name: "Brad")
      org = org_fixture(creator: user)
      brain = brain_fixture(org)
      _machine = running_machine!(brain)

      {:ok, _} =
        %{brain_id: brain.id, user_id: user.id, content: "earlier note"}
        |> Message.user_changeset()
        |> Repo.insert()

      {:ok, _view, html} = live(session_as(conn, user), ~p"/workspace/brains/#{brain.id}/chat")

      assert html =~ "earlier note"
      assert html =~ "Brad"
    end

    test "renders assistant replies as markdown (bold/list/code)", %{conn: conn} do
      user = user_fixture()
      org = org_fixture(creator: user)
      brain = brain_fixture(org)
      _machine = running_machine!(brain)

      {:ok, _} =
        %{brain_id: brain.id, content: "Some **bold** and `code` and:\n\n- one\n- two"}
        |> Message.assistant_changeset()
        |> Repo.insert()

      {:ok, _view, html} = live(session_as(conn, user), ~p"/workspace/brains/#{brain.id}/chat")

      assert html =~ "<strong>bold</strong>"
      # Earmark renders inline code with class="inline"; match permissively
      assert html =~ ~r{<code[^>]*>code</code>}
      assert html =~ "<li>one</li>"
      assert html =~ "<li>two</li>"
    end

    test "user messages are NOT markdown-rendered (plain text only)", %{conn: conn} do
      user = user_fixture(name: "Brad")
      org = org_fixture(creator: user)
      brain = brain_fixture(org)
      _machine = running_machine!(brain)

      {:ok, _} =
        %{brain_id: brain.id, user_id: user.id, content: "I love **markdown**"}
        |> Message.user_changeset()
        |> Repo.insert()

      {:ok, _view, html} = live(session_as(conn, user), ~p"/workspace/brains/#{brain.id}/chat")

      # Asterisks should appear literally, NOT rendered as <strong>
      assert html =~ "I love **markdown**"
      refute html =~ "<strong>markdown</strong>"
    end

    test "shows the thinking bubble on mount when the brain has an outstanding request",
         %{conn: conn} do
      user = user_fixture()
      org = org_fixture(creator: user)
      brain = brain_fixture(org)
      _machine = running_machine!(brain)

      # Simulate "the agent is currently thinking" — registry is the
      # source of truth that survives refresh.
      :ok = GStack.OpenClaw.PendingRegistry.mark_pending(brain.id)

      try do
        {:ok, _view, html} =
          live(session_as(conn, user), ~p"/workspace/brains/#{brain.id}/chat")

        assert html =~ "thinking…"
        assert html =~ "animate-bounce"
      after
        GStack.OpenClaw.PendingRegistry.mark_done(brain.id)
      end
    end

    test "no thinking bubble on mount when nothing is in flight", %{conn: conn} do
      user = user_fixture()
      org = org_fixture(creator: user)
      brain = brain_fixture(org)
      _machine = running_machine!(brain)

      {:ok, _view, html} = live(session_as(conn, user), ~p"/workspace/brains/#{brain.id}/chat")

      refute html =~ "thinking…"
    end

    test "thread container has the ChatScroll hook for sticky-bottom behavior",
         %{conn: conn} do
      user = user_fixture()
      org = org_fixture(creator: user)
      brain = brain_fixture(org)
      _machine = running_machine!(brain)

      {:ok, _view, html} = live(session_as(conn, user), ~p"/workspace/brains/#{brain.id}/chat")

      assert html =~ ~s(phx-hook="ChatScroll")
      assert html =~ ~s(id="chat-thread")
    end

    test "footer doesn't show 'Your brains' or 'Delete brain' on the chat page",
         %{conn: conn} do
      user = user_fixture()
      org = org_fixture(creator: user)
      brain = brain_fixture(org)
      _machine = running_machine!(brain)

      {:ok, _view, html} = live(session_as(conn, user), ~p"/workspace/brains/#{brain.id}/chat")

      refute html =~ "Your brains"
      refute html =~ "Delete brain"
    end

    test "sidebar shows brain name, status, and the user's name", %{conn: conn} do
      user = user_fixture(name: "Brad")
      org = org_fixture(creator: user, name: "Acme Inc")
      brain = brain_fixture(org, name: "Brad's brain")
      _machine = running_machine!(brain)

      {:ok, _view, html} = live(session_as(conn, user), ~p"/workspace/brains/#{brain.id}/chat")

      assert html =~ "<aside"
      assert html =~ "Brad&#39;s brain"
      assert html =~ "Running"
      assert html =~ "Brad"
      # No org name redundancy, no inline sign-out clutter
      refute html =~ "Acme Inc"
      refute html =~ "Sign out"
    end

    test "sidebar drops to 'Degraded' when a gateway-failure system message lands",
         %{conn: conn} do
      user = user_fixture()
      org = org_fixture(creator: user)
      brain = brain_fixture(org)
      _machine = running_machine!(brain)

      # No prior history → starts as Running
      {:ok, view, html} = live(session_as(conn, user), ~p"/workspace/brains/#{brain.id}/chat")
      assert html =~ "Running"
      refute html =~ "Degraded"

      # A gateway-failure system message arrives
      {:ok, msg} =
        %{
          brain_id: brain.id,
          content: "Brain didn't reply: Gateway agent failed; gateway closed (1006)…"
        }
        |> Message.system_changeset()
        |> Repo.insert()

      send(view.pid, {:brain_event, :message, msg})

      html = render(view)
      assert html =~ "Degraded"
      refute html =~ ">Running<"
    end

    test "sidebar climbs back to 'Running' when a real assistant reply lands",
         %{conn: conn} do
      user = user_fixture()
      org = org_fixture(creator: user)
      brain = brain_fixture(org)
      _machine = running_machine!(brain)

      # Pre-existing failure in history → mounts as Degraded
      {:ok, _} =
        %{brain_id: brain.id, content: "Brain didn't reply: gateway closed"}
        |> Message.system_changeset()
        |> Repo.insert()

      {:ok, view, html} = live(session_as(conn, user), ~p"/workspace/brains/#{brain.id}/chat")
      assert html =~ "Degraded"

      # Then a successful assistant reply arrives
      {:ok, msg} =
        %{brain_id: brain.id, content: "PONG"}
        |> Message.assistant_changeset()
        |> Repo.insert()

      send(view.pid, {:brain_event, :message, msg})

      html = render(view)
      assert html =~ "Running"
      refute html =~ "Degraded"
    end

    test "sidebar links the user's name to /workspace/account", %{conn: conn} do
      user = user_fixture(name: "Brad")
      org = org_fixture(creator: user)
      brain = brain_fixture(org)
      _machine = running_machine!(brain)

      {:ok, _view, html} = live(session_as(conn, user), ~p"/workspace/brains/#{brain.id}/chat")

      assert html =~ ~s(href="/workspace/account")
    end

    test "no rename input on the chat page", %{conn: conn} do
      user = user_fixture()
      org = org_fixture(creator: user)
      brain = brain_fixture(org)
      _machine = running_machine!(brain)

      {:ok, _view, html} = live(session_as(conn, user), ~p"/workspace/brains/#{brain.id}/chat")

      refute html =~ ~s(name="brain[name]")
      refute html =~ ~s(phx-submit="rename")
    end

    test "composer is a textarea wired to the ChatComposer hook", %{conn: conn} do
      user = user_fixture()
      org = org_fixture(creator: user)
      brain = brain_fixture(org)
      _machine = running_machine!(brain)

      {:ok, _view, html} = live(session_as(conn, user), ~p"/workspace/brains/#{brain.id}/chat")

      assert html =~ ~s(<textarea)
      assert html =~ ~s(name="chat[content]")
      assert html =~ ~s(phx-hook="ChatComposer")
    end

    test "system messages render as inline metadata, not as a fake brain reply",
         %{conn: conn} do
      user = user_fixture()
      org = org_fixture(creator: user)
      brain = brain_fixture(org)
      _machine = running_machine!(brain)

      {:ok, _} =
        %{brain_id: brain.id, content: "Gateway closed unexpectedly"}
        |> Message.system_changeset()
        |> Repo.insert()

      {:ok, _view, html} = live(session_as(conn, user), ~p"/workspace/brains/#{brain.id}/chat")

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
        |> GStack.Orgs.Membership.changeset()
        |> Repo.insert()

      brain = brain_fixture(org)
      _machine = running_machine!(brain)

      {:ok, _} =
        %{brain_id: brain.id, user_id: me.id, content: "from me"}
        |> Message.user_changeset()
        |> Repo.insert()

      {:ok, _} =
        %{brain_id: brain.id, user_id: teammate.id, content: "from teammate"}
        |> Message.user_changeset()
        |> Repo.insert()

      {:ok, _} =
        %{brain_id: brain.id, content: "from the brain"}
        |> Message.assistant_changeset()
        |> Repo.insert()

      {:ok, _view, html} = live(session_as(conn, me), ~p"/workspace/brains/#{brain.id}/chat")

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
    test "the legacy /workspace/brains/:id (without /chat) returns 404",
         %{conn: conn} do
      user = user_fixture()
      org = org_fixture(creator: user)
      brain = brain_fixture(org)

      conn = get(session_as(conn, user), "/workspace/brains/#{brain.id}")
      assert conn.status == 404
    end
  end
end
