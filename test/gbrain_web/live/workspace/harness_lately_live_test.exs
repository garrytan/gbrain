defmodule GBrainWeb.Workspace.HarnessLatelyLiveTest do
  @moduledoc """
  Coverage for `/workspace/harnesses/:id/lately`.

  The LV reads facts from the in-harness gbrain MCP via a stub that
  doesn't propagate cross-process — every test in this file lands on
  the `{:gbrain_failed, "no stub"}` branch the LV catches and
  converts into chrome + a load-error banner. That's deliberate:
  this file pins everything the chrome owns — title/eyebrow,
  filter-row visibility, filter-explanation copy, load-error
  warming-vs-generic copy, query-param sanitization, and the
  refresh / handle_params re-load path — without depending on
  cross-process StubClient propagation.

  The happy-path (facts render in a day-grouped feed, empty-state
  copy) is unreachable from chrome tests because the stub doesn't
  propagate; the in-harness MCP behaviour lives in the Harnesses
  context tests and a smoke covered elsewhere.
  """

  use GBrainWeb.ConnCase, async: false

  import Ecto.Query
  import Phoenix.LiveViewTest
  import GBrain.TestHelpers

  alias GBrain.Harnesses.OpenClaw.Notes.StubClient
  alias GBrain.Harnesses.OpenClaw.Credential
  alias GBrain.Harnesses.Harness
  alias GBrain.Machines.Machine
  alias GBrain.Repo

  defp running_machine!(harness) do
    {:ok, machine} =
      %{adapter: :docker, status: :running}
      |> Machine.create_changeset()
      |> Repo.insert()

    {:ok, machine} =
      machine
      |> Machine.external_id_changeset("gbrain-machine-#{machine.id}")
      |> Repo.update()

    {:ok, machine} =
      machine
      |> Machine.endpoint_url_changeset("http://127.0.0.1:#{28_000 + harness.id}")
      |> Repo.update()

    {:ok, _harness} =
      harness
      |> Harness.attach_machine_changeset(machine.id)
      |> Repo.update()

    machine
  end

  # Backdate the machine's `inserted_at` so it sits outside the
  # 3-minute warmup window — flips the load-error copy from
  # "still warming up" to the generic "couldn't reach" string.
  defp backdate_machine!(%Machine{} = machine, seconds_ago) do
    past = DateTime.utc_now() |> DateTime.add(-seconds_ago, :second)

    {1, _} =
      Repo.update_all(
        from(m in Machine, where: m.id == ^machine.id),
        set: [inserted_at: past]
      )

    Repo.reload!(machine)
  end

  defp insert_credential!(harness) do
    %{harness_id: harness.id, auth_token: "shared-secret-#{harness.id}"}
    |> Credential.create_changeset()
    |> Repo.insert!()
  end

  defp setup_harness_with_user(conn) do
    user = user_fixture()
    org = org_fixture(creator: user)
    harness = harness_fixture(org)
    machine = running_machine!(harness)
    _ = insert_credential!(harness)

    conn =
      conn
      |> Phoenix.ConnTest.init_test_session(%{})
      |> Plug.Conn.put_session(:user_id, user.id)

    {conn, Repo.reload!(harness), machine}
  end

  describe "auth gate" do
    test "anonymous → redirect", %{conn: conn} do
      org = org_fixture()
      harness = harness_fixture(org)

      assert {:error, {:redirect, %{to: "/"}}} =
               live(conn, ~p"/workspace/harnesses/#{harness.id}/lately")
    end

    test "non-member → redirect to /workspace", %{conn: conn} do
      user = user_fixture()
      org = org_fixture()
      harness = harness_fixture(org)

      conn =
        conn
        |> Phoenix.ConnTest.init_test_session(%{})
        |> Plug.Conn.put_session(:user_id, user.id)

      assert {:error, {:redirect, %{to: "/workspace"}}} =
               live(conn, ~p"/workspace/harnesses/#{harness.id}/lately")
    end

    test "missing harness id → redirect to /workspace", %{conn: conn} do
      user = user_fixture()
      _org = org_fixture(creator: user)

      conn =
        conn
        |> Phoenix.ConnTest.init_test_session(%{})
        |> Plug.Conn.put_session(:user_id, user.id)

      assert {:error, {:redirect, %{to: "/workspace"}}} =
               live(conn, "/workspace/harnesses/99999999/lately")
    end
  end

  describe "chrome — unfiltered" do
    test "renders title, sidebar nav, and the unfiltered docs pointer", %{conn: conn} do
      {conn, harness, _machine} = setup_harness_with_user(conn)

      {:ok, _view, html} = live(conn, ~p"/workspace/harnesses/#{harness.id}/lately")

      # Page title (browser tab) carries the harness name + suffix.
      assert html =~ " — Lately"
      assert html =~ harness.name

      # Sibling nav links in the sidebar — keyed off harness id.
      assert html =~ "/workspace/harnesses/#{harness.id}/chats"

      # h1 carries the plain "Lately" title unfiltered.
      assert html =~ ~s|<h1 class="display text-4xl tracking-tight mt-1">Lately</h1>|

      # The unfiltered docs pointer (the quiet "How a brain is
      # organized" link near the top, not in the filter row) renders.
      assert html =~ "How a brain is organized"
      assert html =~ "/docs/brain/reading-a-brain"

      # Unfiltered subtitle copy.
      assert html =~ "What this brain has been learning"

      # Filter row links DON'T render when unfiltered.
      refute html =~ "← Back to everything"
    end

    test "renders the unfiltered subtitle (the docs-y descriptor)", %{conn: conn} do
      {conn, harness, _machine} = setup_harness_with_user(conn)

      {:ok, _view, html} = live(conn, ~p"/workspace/harnesses/#{harness.id}/lately")

      assert html =~ "The latest extractions"
    end
  end

  describe "filter — notability" do
    test "?notability=high → 'The central facts' title + explanation", %{conn: conn} do
      {conn, harness, _machine} = setup_harness_with_user(conn)

      {:ok, _view, html} =
        live(conn, ~p"/workspace/harnesses/#{harness.id}/lately?notability=high")

      assert html =~ "The central facts"
      assert html =~ "Load-bearing claims"
      # Eyebrow appears when filtered.
      assert html =~ "Lately"
      # Filter row's "Back to everything" link present.
      assert html =~ "← Back to everything"
      # Unfiltered subtitle gone.
      refute html =~ "The latest extractions"
    end

    test "?notability=medium → \"What's been noted\" title + explanation", %{conn: conn} do
      {conn, harness, _machine} = setup_harness_with_user(conn)

      {:ok, _view, html} =
        live(conn, ~p"/workspace/harnesses/#{harness.id}/lately?notability=medium")

      assert html =~ "What&#39;s been noted"
      assert html =~ "Things worth recording"
    end

    test "?notability=low → 'Passing mentions' title + explanation", %{conn: conn} do
      {conn, harness, _machine} = setup_harness_with_user(conn)

      {:ok, _view, html} =
        live(conn, ~p"/workspace/harnesses/#{harness.id}/lately?notability=low")

      assert html =~ "Passing mentions"
      assert html =~ "Aside-level mentions"
    end

    test "invalid notability value is ignored → unfiltered render", %{conn: conn} do
      {conn, harness, _machine} = setup_harness_with_user(conn)

      {:ok, _view, html} =
        live(conn, ~p"/workspace/harnesses/#{harness.id}/lately?notability=bogus")

      # No filter row, no filter-explanation copy.
      refute html =~ "← Back to everything"
      refute html =~ "Load-bearing claims"
      refute html =~ "Aside-level mentions"
      # h1 is the unfiltered "Lately".
      assert html =~ ~s|<h1 class="display text-4xl tracking-tight mt-1">Lately</h1>|
    end
  end

  describe "filter — kind" do
    test "?kind=event → 'Events' title + explanation", %{conn: conn} do
      {conn, harness, _machine} = setup_harness_with_user(conn)

      {:ok, _view, html} =
        live(conn, ~p"/workspace/harnesses/#{harness.id}/lately?kind=event")

      assert html =~ ~s|<h1 class="display text-4xl tracking-tight mt-1">Events</h1>|
      assert html =~ "Things that happened on a specific date"
      assert html =~ "← Back to everything"
    end

    test "?kind=commitment → 'Commitments' title + explanation", %{conn: conn} do
      {conn, harness, _machine} = setup_harness_with_user(conn)

      {:ok, _view, html} =
        live(conn, ~p"/workspace/harnesses/#{harness.id}/lately?kind=commitment")

      assert html =~ ~s|<h1 class="display text-4xl tracking-tight mt-1">Commitments</h1>|
      assert html =~ "Promises and obligations"
    end

    test "?kind=belief → 'Beliefs' title + explanation", %{conn: conn} do
      {conn, harness, _machine} = setup_harness_with_user(conn)

      {:ok, _view, html} =
        live(conn, ~p"/workspace/harnesses/#{harness.id}/lately?kind=belief")

      assert html =~ ~s|<h1 class="display text-4xl tracking-tight mt-1">Beliefs</h1>|
      assert html =~ "What someone holds to be true"
    end

    test "?kind=preference → 'Preferences' title + explanation", %{conn: conn} do
      {conn, harness, _machine} = setup_harness_with_user(conn)

      {:ok, _view, html} =
        live(conn, ~p"/workspace/harnesses/#{harness.id}/lately?kind=preference")

      assert html =~ ~s|<h1 class="display text-4xl tracking-tight mt-1">Preferences</h1>|
      assert html =~ "What someone wants to happen"
    end

    test "?kind=fact → 'Standing facts' title + explanation", %{conn: conn} do
      {conn, harness, _machine} = setup_harness_with_user(conn)

      {:ok, _view, html} =
        live(conn, ~p"/workspace/harnesses/#{harness.id}/lately?kind=fact")

      assert html =~ ~s|<h1 class="display text-4xl tracking-tight mt-1">Standing facts</h1>|
      assert html =~ "Standing claims about the world"
    end

    test "invalid kind value is ignored → unfiltered render", %{conn: conn} do
      {conn, harness, _machine} = setup_harness_with_user(conn)

      {:ok, _view, html} =
        live(conn, ~p"/workspace/harnesses/#{harness.id}/lately?kind=nonsense")

      refute html =~ "← Back to everything"
      refute html =~ "Things that happened on a specific date"
      assert html =~ ~s|<h1 class="display text-4xl tracking-tight mt-1">Lately</h1>|
    end
  end

  describe "filter — notability + kind combined" do
    # The LV's title/explanation funcs match on notability first; the
    # kind clauses require notability=nil. So a high-and-event combo
    # surfaces the "central" copy, not the "event" copy. Pin that —
    # quiet documentation of precedence so a future refactor that
    # silently flips it gets caught.
    test "both filters → notability wins for title + explanation", %{conn: conn} do
      {conn, harness, _machine} = setup_harness_with_user(conn)

      {:ok, _view, html} =
        live(conn, ~p"/workspace/harnesses/#{harness.id}/lately?notability=high&kind=event")

      assert html =~ "The central facts"
      assert html =~ "Load-bearing claims"
      refute html =~ "Things that happened on a specific date"
    end
  end

  describe "load-error copy" do
    test "fresh machine → 'still warming up' copy", %{conn: conn} do
      {conn, harness, _machine} = setup_harness_with_user(conn)

      {:ok, _view, html} = live(conn, ~p"/workspace/harnesses/#{harness.id}/lately")

      # `LoadError.report/3` short-circuits to the warming copy when
      # the harness's current machine is inside the 3-minute boot
      # window.
      assert html =~ "still warming up"
      refute html =~ "Couldn&#39;t reach this brain right now"
    end

    test "machine outside warmup window → generic 'couldn't reach' copy", %{conn: conn} do
      {conn, harness, machine} = setup_harness_with_user(conn)
      _ = backdate_machine!(machine, 60 * 30)

      {:ok, _view, html} = live(conn, ~p"/workspace/harnesses/#{harness.id}/lately")

      assert html =~ "Couldn&#39;t reach this brain right now"
      refute html =~ "still warming up"
    end

    test "the load-error banner sits in a role=status region", %{conn: conn} do
      {conn, harness, _machine} = setup_harness_with_user(conn)

      {:ok, _view, html} = live(conn, ~p"/workspace/harnesses/#{harness.id}/lately")

      # Screen-reader announces the load-failure copy; keep the
      # role=status pin so a future restructure can't silently drop
      # accessibility.
      assert html =~ ~s|role="status"|
    end
  end

  describe "handle_params — patch into a filter" do
    test "patching to ?notability=high re-renders with the filtered title",
         %{conn: conn} do
      {conn, harness, _machine} = setup_harness_with_user(conn)

      {:ok, view, html} = live(conn, ~p"/workspace/harnesses/#{harness.id}/lately")
      assert html =~ ~s|<h1 class="display text-4xl tracking-tight mt-1">Lately</h1>|

      patched_html =
        view
        |> render_patch(~p"/workspace/harnesses/#{harness.id}/lately?notability=high")

      assert patched_html =~ "The central facts"
      assert patched_html =~ "← Back to everything"
    end

    test "patching back to bare ?lately clears the filter", %{conn: conn} do
      {conn, harness, _machine} = setup_harness_with_user(conn)

      {:ok, view, _html} =
        live(conn, ~p"/workspace/harnesses/#{harness.id}/lately?kind=event")

      assert render(view) =~ "Events"

      cleared = render_patch(view, ~p"/workspace/harnesses/#{harness.id}/lately")

      assert cleared =~ ~s|<h1 class="display text-4xl tracking-tight mt-1">Lately</h1>|
      refute cleared =~ "← Back to everything"
    end

    test "patching from one filter to another swaps title + explanation",
         %{conn: conn} do
      {conn, harness, _machine} = setup_harness_with_user(conn)

      {:ok, view, _html} =
        live(conn, ~p"/workspace/harnesses/#{harness.id}/lately?notability=high")

      first = render(view)
      assert first =~ "The central facts"

      second =
        view
        |> render_patch(~p"/workspace/harnesses/#{harness.id}/lately?kind=commitment")

      assert second =~ "Commitments"
      assert second =~ "Promises and obligations"
      refute second =~ "Load-bearing claims"
    end
  end

  describe "regression — atom-conversion safety" do
    # The LV used to call `String.to_existing_atom/1` on validated
    # query-string values. That's a latent crash: the
    # `:medium`/`:commitment`/`:belief`/`:preference` atoms aren't
    # referenced anywhere else at runtime, so visiting
    # `?notability=medium` from a cold BEAM would `:badarg` out of
    # `handle_params`. Every filter URL must mount without raising.
    test "every validated filter URL mounts cleanly", %{conn: conn} do
      {conn, harness, _machine} = setup_harness_with_user(conn)

      filter_urls =
        for notability <- [nil, "high", "medium", "low"],
            kind <- [nil, "fact", "event", "commitment", "belief", "preference"] do
          params =
            [
              if(notability, do: "notability=#{notability}"),
              if(kind, do: "kind=#{kind}")
            ]
            |> Enum.reject(&is_nil/1)

          case params do
            [] -> "/workspace/harnesses/#{harness.id}/lately"
            ps -> "/workspace/harnesses/#{harness.id}/lately?" <> Enum.join(ps, "&")
          end
        end

      for url <- filter_urls do
        assert {:ok, _view, html} = live(conn, url), "expected #{url} to mount cleanly"
        # Harness name in the chrome confirms a full render path,
        # not a half-mount that swallowed an exception.
        assert html =~ harness.name, "expected #{url} to include harness name"
      end
    end
  end

  describe "stub propagation — happy path documentation" do
    # SKIP: needs gbrain MCP stub propagation across the LV mount
    # process. The other tests in this file cover the load-failure
    # branch which is what users actually see when the in-harness
    # plugin is unreachable. When the StubClient learns to ride the
    # `$callers` chain through Phoenix.LiveViewTest's mount-process
    # boundary, replace this with happy-path day-grouping +
    # empty-state assertions.
    test "stages a recall stub but the LV still falls through to the load-error branch",
         %{conn: conn} do
      {conn, harness, _machine} = setup_harness_with_user(conn)

      StubClient.put_gbrain_call(harness.id, "recall", %{"facts" => []})

      {:ok, _view, html} = live(conn, ~p"/workspace/harnesses/#{harness.id}/lately")

      # Documenting current reality: stub doesn't propagate, so we
      # land in the load-error branch and never render the empty
      # state.
      assert html =~ "still warming up" or html =~ "Couldn&#39;t reach this brain"
    end
  end
end
