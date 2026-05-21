defmodule GBrainWeb.Workspace.HarnessTimelineLiveTest do
  @moduledoc """
  Focused coverage for `/workspace/harnesses/:id/timeline`.

  `BrainBrowserLivesTest` already pins the chrome-only smoke
  (auth/redirect + title) for this LV; this file pins the
  bits unique to Timeline: the `?entity=` filter chip, the
  display-name normaliser for the title/chip, the "Clear" link
  back to the unfiltered URL, the load-error branch when the
  in-harness MCP stub fails to propagate cross-process, and the
  "no machine yet" failure mode.

  Like the other brain-browser tests we do NOT try to make
  `StubClient.put_gbrain_call/3` propagate into the LV mount
  process — the LV catches the failure and renders the page
  chrome, which is what we assert against.
  """

  use GBrainWeb.ConnCase, async: false

  import Phoenix.LiveViewTest
  import GBrain.TestHelpers

  alias GBrain.Harnesses.Harness
  alias GBrain.Harnesses.OpenClaw.Credential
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

  defp insert_credential!(harness) do
    %{harness_id: harness.id, auth_token: "shared-secret-#{harness.id}"}
    |> Credential.create_changeset()
    |> Repo.insert!()
  end

  defp setup_authorized(conn) do
    user = user_fixture()
    org = org_fixture(creator: user)
    harness = harness_fixture(org)
    _ = running_machine!(harness)
    _ = insert_credential!(harness)

    conn =
      conn
      |> Phoenix.ConnTest.init_test_session(%{})
      |> Plug.Conn.put_session(:user_id, user.id)

    {conn, Repo.reload!(harness)}
  end

  defp session_as(conn, user) do
    conn
    |> Phoenix.ConnTest.init_test_session(%{})
    |> Plug.Conn.put_session(:user_id, user.id)
  end

  describe "mount → auth" do
    test "anonymous → redirects home", %{conn: conn} do
      org = org_fixture()
      harness = harness_fixture(org)

      assert {:error, {:redirect, %{to: "/"}}} =
               live(conn, ~p"/workspace/harnesses/#{harness.id}/timeline")
    end

    test "non-member → redirects to /workspace", %{conn: conn} do
      other = user_fixture()
      org = org_fixture()
      harness = harness_fixture(org)

      assert {:error, {:redirect, %{to: "/workspace"}}} =
               live(session_as(conn, other), ~p"/workspace/harnesses/#{harness.id}/timeline")
    end

    test "non-existent harness id → redirects to /workspace", %{conn: conn} do
      user = user_fixture()

      assert {:error, {:redirect, %{to: "/workspace"}}} =
               live(session_as(conn, user), ~p"/workspace/harnesses/9999999/timeline")
    end

    test "non-integer harness id → redirects to /workspace", %{conn: conn} do
      user = user_fixture()

      assert {:error, {:redirect, %{to: "/workspace"}}} =
               live(session_as(conn, user), "/workspace/harnesses/not-a-number/timeline")
    end
  end

  describe "render → chrome + title + subtitle" do
    test "no filter → title is 'On record' + subtitle is the unfiltered prose", %{conn: conn} do
      {conn, harness} = setup_authorized(conn)

      {:ok, _view, html} = live(conn, ~p"/workspace/harnesses/#{harness.id}/timeline")

      assert html =~ harness.name
      assert html =~ " — Timeline"
      assert html =~ "On record"
      # Eyebrow is just the harness name when unfiltered.
      refute html =~ "#{harness.name} · Timeline"
      assert html =~ "Every statement extracted from this brain"
      # The "How a brain is organized" affordance only renders on the
      # unfiltered view.
      assert html =~ "How a brain is organized"
    end

    test "no filter, no machine → still renders chrome + load_error copy", %{conn: conn} do
      # No machine attached → list_facts returns {:error, :no_machine},
      # the LV catches it and renders the @load_error region. Harness
      # was just inserted, so warming_up? returns false (no machine,
      # no recently_booted clause), and we get the generic "Couldn't
      # reach this brain" copy.
      user = user_fixture()
      org = org_fixture(creator: user)
      harness = harness_fixture(org)

      {:ok, _view, html} =
        live(session_as(conn, user), ~p"/workspace/harnesses/#{harness.id}/timeline")

      assert html =~ harness.name
      assert html =~ "On record"
      assert html =~ "Couldn&#39;t reach this brain"
    end
  end

  describe "render → ?entity= filter" do
    test "people slug → title becomes the display name + clear link points home", %{conn: conn} do
      {conn, harness} = setup_authorized(conn)

      {:ok, _view, html} =
        live(conn, ~p"/workspace/harnesses/#{harness.id}/timeline?entity=people-jamie-rivera")

      # The page title (`<title>`) carries the filter name and the
      # eyebrow flips to the harness · Timeline form.
      assert html =~ "Jamie Rivera"
      assert html =~ "#{harness.name} · Timeline"
      # Filtered subtitle copy.
      assert html =~ "Everything on record about this entity"
      refute html =~ "Every statement extracted from this brain"
      # The "Showing <entity>" chip.
      assert html =~ "Showing"
      assert html =~ "Jamie Rivera"
      # The "Clear" affordance navigates back to the unfiltered URL.
      assert html =~ ~s(href="/workspace/harnesses/#{harness.id}/timeline")
      # The structure-doc footnote only renders on the unfiltered view.
      refute html =~ "How a brain is organized"
    end

    test "organizations slug → display name strips the prefix and title-cases", %{conn: conn} do
      {conn, harness} = setup_authorized(conn)

      {:ok, _view, html} =
        live(conn, ~p"/workspace/harnesses/#{harness.id}/timeline?entity=organizations-acme-inc")

      assert html =~ "Acme Inc"
      refute html =~ "organizations-acme-inc"
    end

    test "city-of-* slug → display name keeps 'City of' prefix verbatim", %{conn: conn} do
      {conn, harness} = setup_authorized(conn)

      {:ok, _view, html} =
        live(
          conn,
          ~p"/workspace/harnesses/#{harness.id}/timeline?entity=city-of-san-francisco"
        )

      # `strip_known_prefix` returns `"City of san-francisco"`, then
      # `String.split("-") |> Enum.map_join(" ", &capitalize_word/1)`
      # capitalizes only the first letter of each split word (so the
      # already-cased "City of " literal survives the round trip and
      # the trailing "francisco" becomes "Francisco"). The middle
      # word "san" stays lowercased because `String.capitalize/1`
      # lowercases everything after the first char of the chunk.
      assert html =~ "City of san Francisco"
    end

    test "slug with particles → particles stay lowercase, real words capitalize", %{conn: conn} do
      {conn, harness} = setup_authorized(conn)

      {:ok, _view, html} =
        live(
          conn,
          ~p"/workspace/harnesses/#{harness.id}/timeline?entity=people-emma-van-der-berg"
        )

      # "van" and "der" are in the @particles list → stay lowercase.
      assert html =~ "Emma van der Berg"
    end

    test "empty ?entity= → data path treats as no filter, render path treats as active",
         %{conn: conn} do
      {conn, harness} = setup_authorized(conn)

      {:ok, _view, html} = live(conn, "/workspace/harnesses/#{harness.id}/timeline?entity=")

      # `maybe_put_entity/2` short-circuits on "", so the recall call
      # is unfiltered (the data path). But the render side checks
      # `@active_entity` truthiness, and "" is truthy in Elixir → the
      # "Showing" chip and the filtered subtitle still render. This
      # documents the current behaviour; if the LV is later tightened
      # to coerce "" → nil at handle_params, flip this test.
      assert html =~ "Showing"
      assert html =~ "Everything on record about this entity"
      refute html =~ "On record"
    end
  end

  describe "render → load_error branch" do
    test "stub returns 'no stub' for recall → load_error region renders, not empty-state",
         %{conn: conn} do
      # Cross-process stub propagation doesn't reach the LV mount
      # process here, so the recall call returns
      # `{:error, {:gbrain_failed, "no stub"}}` and load_timeline
      # routes through LoadError.report/3. With a freshly inserted
      # machine, warming_up? is true → "warming up" copy.
      {conn, harness} = setup_authorized(conn)

      {:ok, _view, html} = live(conn, ~p"/workspace/harnesses/#{harness.id}/timeline")

      assert html =~ "warming up" or html =~ "Couldn&#39;t reach this brain"
      # When load_error is set, the empty-state copy must NOT render —
      # the cond in render/1 returns the load_error pane and short-
      # circuits the years==[] branch.
      refute html =~ "Nothing on the timeline yet"
    end

    test "load_error branch on a filtered view does not render the entity empty-state",
         %{conn: conn} do
      {conn, harness} = setup_authorized(conn)

      {:ok, _view, html} =
        live(conn, ~p"/workspace/harnesses/#{harness.id}/timeline?entity=people-someone")

      # Chip + clear link render even when load fails — the filter UX
      # lives outside the years/empty/error cond.
      assert html =~ "Showing"
      assert html =~ "Someone"
      # And the year-jumper aside isn't rendered when there are no
      # years at all.
      refute html =~ ~s(aria-label="Jump to year")
    end
  end

  describe "handle_params → patch on entity change" do
    test "live_patch from unfiltered to ?entity=… swaps the title + chip", %{conn: conn} do
      {conn, harness} = setup_authorized(conn)

      {:ok, view, html} = live(conn, ~p"/workspace/harnesses/#{harness.id}/timeline")
      assert html =~ "On record"
      refute html =~ "Showing"

      patched =
        view
        |> render_patch(~p"/workspace/harnesses/#{harness.id}/timeline?entity=people-jane-doe")

      assert patched =~ "Jane Doe"
      assert patched =~ "Showing"
      # Eyebrow flips when filtered.
      assert patched =~ "#{harness.name} · Timeline"
    end
  end
end
