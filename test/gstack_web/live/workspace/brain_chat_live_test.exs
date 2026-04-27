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

  test "renders the brain name and org context for a member", %{conn: conn} do
    user = user_fixture()
    org = org_fixture(creator: user, name: "Acme Inc")
    brain = brain_fixture(org, name: "Brad's brain")

    {:ok, _view, html} = live(session_as(conn, user), ~p"/workspace/brains/#{brain.id}/chat")
    assert html =~ "Brad&#39;s brain"
    assert html =~ "Acme Inc"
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

    test "sidebar shows org, brain name, status, user, and sign out",
         %{conn: conn} do
      user = user_fixture(name: "Brad")
      org = org_fixture(creator: user, name: "Acme Inc")
      brain = brain_fixture(org, name: "Brad's brain")
      _machine = running_machine!(brain)

      {:ok, _view, html} = live(session_as(conn, user), ~p"/workspace/brains/#{brain.id}/chat")

      assert html =~ "<aside"
      assert html =~ "Acme Inc"
      assert html =~ "Brad&#39;s brain"
      assert html =~ "Running"
      assert html =~ "Brad"
      assert html =~ "Sign out"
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

    test "my own messages render right-aligned; agent stays on the left",
         %{conn: conn} do
      user = user_fixture(name: "Brad")
      org = org_fixture(creator: user)
      brain = brain_fixture(org)
      _machine = running_machine!(brain)

      {:ok, _} =
        %{brain_id: brain.id, user_id: user.id, content: "from me"}
        |> Message.user_changeset()
        |> Repo.insert()

      {:ok, _} =
        %{brain_id: brain.id, content: "from the brain"}
        |> Message.assistant_changeset()
        |> Repo.insert()

      {:ok, _view, html} = live(session_as(conn, user), ~p"/workspace/brains/#{brain.id}/chat")

      # Self message: right-aligned <li>, plain text content (no avatar)
      assert html =~ "justify-end"
      assert html =~ "from me"
      assert html =~ ~s(class="max-w-[80%] text-right")

      # Agent message: left-aligned, has avatar
      assert html =~ "justify-start"
      assert html =~ "from the brain"
      assert html =~ ~s(class="flex gap-3 max-w-[85%]")
    end

    test "other org members' messages render on the left (not mine)", %{conn: conn} do
      me = user_fixture(name: "Me")
      teammate = user_fixture(name: "Teammate")
      org = org_fixture(creator: me)

      # add teammate to org
      {:ok, _} =
        %{org_id: org.id, user_id: teammate.id, role: :member}
        |> GStack.Orgs.Membership.changeset()
        |> Repo.insert()

      brain = brain_fixture(org)
      _machine = running_machine!(brain)

      {:ok, _} =
        %{brain_id: brain.id, user_id: teammate.id, content: "hi from teammate"}
        |> Message.user_changeset()
        |> Repo.insert()

      {:ok, _view, html} = live(session_as(conn, me), ~p"/workspace/brains/#{brain.id}/chat")

      # Teammate message is left-aligned with their name visible.
      # Since right-aligned messages don't show the author name, the appearance
      # of "Teammate" alongside the content is the proof it landed on the left.
      assert html =~ "hi from teammate"
      assert html =~ "Teammate"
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
