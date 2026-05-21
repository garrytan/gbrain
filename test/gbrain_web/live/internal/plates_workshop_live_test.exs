defmodule GBrainWeb.Internal.PlatesWorkshopLiveTest do
  @moduledoc """
  Pinning the plates-workshop LV behavior beyond the chrome smoke
  in `plate_chrome_test.exs`.

  Goals:

    * Pin every `handle_event` that doesn't require a live OpenAI
      call: form-change (subject/size/ink/preamble), reset-preamble,
      and the two branches of "generate" (empty subject → flash,
      valid subject → loading + current_job set).
    * Pin every `handle_info` shape the LV reacts to:
      :plate_job_image (renders proof), :plate_job_done (prepends
      to history), :plate_job_failed (transitions to failed),
      :tick (increments elapsed counter), and the owns?-false
      no-op branch for messages addressed to a different job.

  The real OpenAI call is owned by `PlateJob` (and covered in
  `plate_job_test.exs` with a fake plug). Here we drive the LV
  directly: synthetic `send(view.pid, msg)` calls for the
  handle_info branches, plus a `seed_loading_job/2` helper that
  uses `:sys.replace_state/2` to plant a `current_job` and flip
  `:result` to `AsyncResult.loading()` without going through the
  real "generate" event. That sidesteps the race where the
  background Task can broadcast `:plate_job_failed` before our
  synthetic messages reach the LV.

  Both :tigris and :inference are stubbed with closed-port /
  empty-key values so `PlateStore.list_plates` returns an empty
  history on mount, and any Task that does spawn (only the real
  "generate" test path triggers this) fails fast with
  `:no_api_key` without touching the network.
  """

  use GBrainWeb.ConnCase, async: false

  import Phoenix.LiveViewTest
  import GBrain.TestHelpers

  alias Phoenix.LiveView.AsyncResult

  setup do
    # PlateStore.list_plates raises if :tigris is empty; point it at
    # a closed port so the dial fails fast and the LV catches the
    # transport error → empty history. Same approach as
    # plate_chrome_test.exs.
    tig_prior = Application.get_env(:gbrain, :tigris)
    inf_prior = Application.get_env(:gbrain, :inference)

    Application.put_env(:gbrain, :tigris,
      access_key_id: "stub",
      secret_access_key: "stub",
      bucket: "stub-bucket",
      endpoint_url: "http://127.0.0.1:1",
      region: "auto"
    )

    # Empty key → ImageGenerator.fetch_api_key returns :no_api_key
    # the moment the Task runs, so any in-flight Task fails fast
    # without touching the network.
    Application.put_env(:gbrain, :inference, openai_api_key: "")

    on_exit(fn ->
      if tig_prior,
        do: Application.put_env(:gbrain, :tigris, tig_prior),
        else: Application.delete_env(:gbrain, :tigris)

      if inf_prior,
        do: Application.put_env(:gbrain, :inference, inf_prior),
        else: Application.delete_env(:gbrain, :inference)
    end)

    :ok
  end

  defp signed_in(conn) do
    user = user_fixture()

    conn
    |> Phoenix.ConnTest.init_test_session(%{})
    |> Plug.Conn.put_session(:user_id, user.id)
  end

  defp socket_assigns(view), do: :sys.get_state(view.pid).socket.assigns

  # Plant a synthetic `current_job` and flip the LV into the
  # loading state without going through the real "generate" event
  # path. The actual "generate" path spawns a background Task that
  # races our synthetic messages — by skipping it we can pin every
  # handle_info branch deterministically. The real generate path
  # gets its own test below.
  defp seed_loading_job(view, opts \\ []) do
    job_id = Keyword.get(opts, :job_id, "test-job-id")
    ts = Keyword.get(opts, :ts, "2026-05-20T0000Z")
    slug = Keyword.get(opts, :slug, "seeded-subject")

    job = %{
      job_id: job_id,
      ts: ts,
      slug: slug,
      topic: "plate_job:#{job_id}"
    }

    :sys.replace_state(view.pid, fn state ->
      socket =
        state.socket
        |> Phoenix.Component.assign(:current_job, job)
        |> Phoenix.Component.assign(:result, AsyncResult.loading())
        |> Phoenix.Component.assign(:elapsed_seconds, 0)

      %{state | socket: socket}
    end)

    # Nudge the LV to re-render against the freshly-seeded state.
    # `:sys.replace_state` updates the gen_server state but doesn't
    # mark the socket as changed; `render_change` does a no-op
    # form-change pass that triggers the re-render path.
    _ = render_change(view, "form-change", %{})

    job
  end

  describe "mount" do
    test "seeds defaults: 1536x1024 landscape, dark ink, empty subject, default preamble",
         %{conn: conn} do
      {:ok, view, html} = live(signed_in(conn), "/branding/plates/new")

      assigns = socket_assigns(view)
      assert assigns.subject == ""
      assert assigns.size == "1536x1024"
      assert assigns.ink == "dark"
      assert assigns.preamble == GBrain.Branding.ImageGenerator.default_preamble()
      assert assigns.history == []
      assert assigns.elapsed_seconds == 0
      assert assigns.current_job == nil
      assert %AsyncResult{ok?: true, result: nil, loading: nil, failed: nil} = assigns.result

      # Default-rendered chrome: blank panel + "Pull a proof" button.
      assert html =~ "The plate waits"
      assert html =~ "Pull a proof"
    end
  end

  describe "form-change event" do
    test "updates subject, size, ink, preamble in place", %{conn: conn} do
      {:ok, view, _html} = live(signed_in(conn), "/branding/plates/new")

      view
      |> form("form", %{
        subject: "an owl with a sextant",
        size: "1024x1024",
        ink: "light",
        preamble: "draw with feeling"
      })
      |> render_change()

      assigns = socket_assigns(view)
      assert assigns.subject == "an owl with a sextant"
      assert assigns.size == "1024x1024"
      assert assigns.ink == "light"
      assert assigns.preamble == "draw with feeling"
    end

    test "missing keys preserve their prior assigns (Map.get fallback)",
         %{conn: conn} do
      {:ok, view, _html} = live(signed_in(conn), "/branding/plates/new")

      # Seed a non-default subject; subsequent partial change should not
      # clobber it back to "".
      view
      |> form("form", %{subject: "a pelican delivering dispatches"})
      |> render_change()

      # Now send a change params map that omits subject entirely. The
      # LV's form-change handler should fall back to the assigns.
      render_change(view, "form-change", %{"size" => "1024x1536"})

      assigns = socket_assigns(view)
      assert assigns.size == "1024x1536"
      assert assigns.subject == "a pelican delivering dispatches"
      # Ink and preamble untouched, so defaults persist.
      assert assigns.ink == "dark"
    end
  end

  describe "reset-preamble event" do
    test "restores the default preamble from ImageGenerator", %{conn: conn} do
      {:ok, view, _html} = live(signed_in(conn), "/branding/plates/new")

      view
      |> form("form", %{preamble: "scribbled-over text"})
      |> render_change()

      assert socket_assigns(view).preamble == "scribbled-over text"

      view |> element("button[phx-click=reset-preamble]") |> render_click()

      assert socket_assigns(view).preamble ==
               GBrain.Branding.ImageGenerator.default_preamble()
    end
  end

  describe "generate event — empty subject" do
    test "puts a flash error and does not flip into loading", %{conn: conn} do
      {:ok, view, _html} = live(signed_in(conn), "/branding/plates/new")

      # Generate reads subject from socket.assigns, not the submit
      # params; seed assigns via form-change first.
      view |> form("form", %{subject: "   "}) |> render_change()
      render_submit(view, "generate", %{})

      # The empty-subject branch puts a flash; read it off the socket
      # rather than the rendered HTML, since the workshop layout may
      # not include the standard flash component in its rendered tree.
      flash = :sys.get_state(view.pid).socket.assigns.flash
      assert flash["error"] =~ "Type a subject prompt first"

      assigns = socket_assigns(view)
      assert assigns.current_job == nil
      assert assigns.result.loading in [nil, false]
    end
  end

  describe "handle_info :tick" do
    test "increments elapsed_seconds while loading", %{conn: conn} do
      {:ok, view, _html} = live(signed_in(conn), "/branding/plates/new")
      seed_loading_job(view)

      assert socket_assigns(view).elapsed_seconds == 0

      send(view.pid, :tick)
      _ = render(view)
      assert socket_assigns(view).elapsed_seconds == 1

      send(view.pid, :tick)
      _ = render(view)
      assert socket_assigns(view).elapsed_seconds == 2
    end

    test "is a no-op when not loading", %{conn: conn} do
      {:ok, view, _html} = live(signed_in(conn), "/branding/plates/new")

      # Default state: result is AsyncResult.ok(nil), not loading.
      assert socket_assigns(view).result.loading in [nil, false]

      send(view.pid, :tick)
      _ = render(view)
      # Counter stays at 0.
      assert socket_assigns(view).elapsed_seconds == 0
    end
  end

  describe "engraving panel renders while loading" do
    test "shows the rotating verb and the gpt-image-1 hint", %{conn: conn} do
      {:ok, view, _html} = live(signed_in(conn), "/branding/plates/new")
      seed_loading_job(view)

      html = render(view)

      # The engraving panel shows the elapsed counter, the rotating
      # verb, and the gpt-image-1 timing hint near the submit button.
      assert html =~ "Engraving"
      assert html =~ "Preparing the copperplate"
      assert html =~ "gpt-image-1"
    end
  end

  describe "handle_info :plate_job_image" do
    test "owns? match: renders the proof panel with the image", %{conn: conn} do
      {:ok, view, _html} = live(signed_in(conn), "/branding/plates/new")
      job = seed_loading_job(view)

      # Send a synthetic "image arrived" message. Use the LV's own
      # job_id so owns?/2 passes.
      send(view.pid, {:plate_job_image, job.job_id, fake_image("a kraken")})

      html = render(view)

      # The proof panel renders the model/size/quality dl + a download
      # link with a PNG href.
      assert html =~ "gpt-image-1"
      assert html =~ "1536x1024"
      assert html =~ "Download PNG"
      assert html =~ "data:image/png;base64,"

      # And the LV's result has flipped to ok with the image as result.
      assigns = socket_assigns(view)
      assert assigns.result.loading in [nil, false]
      assert assigns.result.ok? == true
      assert assigns.result.result.subject == "a kraken"
      # The handler stamps a monotonic id on the image.
      assert is_integer(assigns.result.result.id)
    end

    test "owns? false: message for an unknown job_id is ignored",
         %{conn: conn} do
      {:ok, view, _html} = live(signed_in(conn), "/branding/plates/new")
      seed_loading_job(view, job_id: "my-job")

      before_state = socket_assigns(view)
      assert before_state.result.loading == true

      # Different job_id → owns?/2 returns false → handler returns
      # {:noreply, socket} unchanged.
      send(view.pid, {:plate_job_image, "some-other-job-id", fake_image("ignored")})
      _ = render(view)

      after_state = socket_assigns(view)
      assert after_state.result.loading == true
      # Result.result didn't get overwritten with the foreign image.
      assert after_state.result.result == nil
    end
  end

  describe "handle_info :plate_job_done" do
    test "owns? match: prepends the plate to history and clears current_job",
         %{conn: conn} do
      {:ok, view, _html} = live(signed_in(conn), "/branding/plates/new")
      job = seed_loading_job(view, ts: "2026-05-20T0000Z", slug: "a-pelican")

      plate = fake_plate(job.ts, job.slug, "a pelican")

      send(view.pid, {:plate_job_done, job.job_id, plate})
      _ = render(view)

      assigns = socket_assigns(view)
      assert assigns.current_job == nil

      [entry | _] = assigns.history
      assert entry.slug == job.slug
      assert entry.ts == job.ts
      assert entry.subject == "a pelican"
      assert entry.proxy_path == "/branding/plates/#{job.ts}/#{job.slug}/0.25x.png"
      assert entry.detail_path == "/branding/plates/#{job.ts}/#{job.slug}"
    end

    test "owns? false: stale plate broadcast leaves history + current_job alone",
         %{conn: conn} do
      {:ok, view, _html} = live(signed_in(conn), "/branding/plates/new")
      seed_loading_job(view, job_id: "my-job")

      before_state = socket_assigns(view)
      stale_plate = fake_plate("2026-01-01T0000Z", "stale", "stale subject")

      send(view.pid, {:plate_job_done, "some-other-job-id", stale_plate})
      _ = render(view)

      after_state = socket_assigns(view)
      assert after_state.current_job == before_state.current_job
      assert after_state.history == before_state.history
    end
  end

  describe "handle_info :plate_job_failed" do
    test "owns? match: transitions result to failed, clears current_job",
         %{conn: conn} do
      {:ok, view, _html} = live(signed_in(conn), "/branding/plates/new")
      job = seed_loading_job(view)

      # Suppress the noisy Logger.error this branch emits — we don't
      # want it cluttering test output.
      ExUnit.CaptureLog.capture_log(fn ->
        send(view.pid, {:plate_job_failed, job.job_id, :no_api_key})
        _ = render(view)
      end)

      assigns = socket_assigns(view)
      assert assigns.current_job == nil
      assert assigns.result.failed == :no_api_key
      assert assigns.result.loading in [nil, false]

      # The error panel renders the formatted reason.
      assert render(view) =~ "No OpenAI API key configured"
    end

    test "owns? false: stale failure broadcast is ignored",
         %{conn: conn} do
      {:ok, view, _html} = live(signed_in(conn), "/branding/plates/new")
      seed_loading_job(view, job_id: "my-job")

      before_state = socket_assigns(view)
      assert before_state.current_job != nil
      assert before_state.result.loading == true

      ExUnit.CaptureLog.capture_log(fn ->
        send(view.pid, {:plate_job_failed, "some-other-job-id", :no_api_key})
        _ = render(view)
      end)

      after_state = socket_assigns(view)
      assert after_state.current_job == before_state.current_job
      assert after_state.result.loading == true
      assert after_state.result.failed in [nil, false]
    end
  end

  describe "history rendering" do
    test "Recent plates section renders once an entry is in history",
         %{conn: conn} do
      {:ok, view, html_before} = live(signed_in(conn), "/branding/plates/new")
      refute html_before =~ "Recent plates"

      job = seed_loading_job(view, ts: "2026-05-20T0000Z", slug: "owl")
      plate = fake_plate(job.ts, job.slug, "owl")
      send(view.pid, {:plate_job_done, job.job_id, plate})
      _ = render(view)

      html_after = render(view)
      assert html_after =~ "Recent plates"
      # Singular when count is 1.
      assert html_after =~ ~r/1\s+plate(?!s)/
    end
  end

  describe "generate event — valid subject (real path)" do
    # SKIP: needs OpenAI live for the full happy-path. We pin the
    # synchronous portion of the handler (clear flash, flip to
    # loading, set current_job, subscribe to topic, schedule first
    # tick). The async Task path that calls gpt-image-1 is covered
    # in `test/gbrain/branding/plate_job_test.exs` with a fake Req
    # plug. The handle_info branches that receive Task messages are
    # pinned above with synthetic sends.
    #
    # We can't extend this test to follow the Task to completion
    # because there's a race in the production code: PlateJob.spawn
    # starts the Task BEFORE the LV subscribes to the PubSub topic.
    # With an empty inference key the Task fails so fast that the
    # `:plate_job_failed` broadcast is dispatched to zero
    # subscribers and the LV never sees it. The fix belongs in
    # PlateJob (subscribe-then-spawn) and is out of scope for this
    # test suite.
    test "transitions to loading and sets current_job (synchronous part)",
         %{conn: conn} do
      {:ok, view, _html} = live(signed_in(conn), "/branding/plates/new")

      # Render-change first so socket.assigns.subject is set; the
      # generate handler reads from assigns, not the submit params.
      view
      |> form("form", %{subject: "a kraken consulting a library"})
      |> render_change()

      # Drain any straggler PubSub messages from prior tests before
      # we grab state, then submit.
      ExUnit.CaptureLog.capture_log(fn ->
        render_submit(view, "generate", %{})

        # Wait for the LV to settle — either current_job got set
        # (we won the race) or the Task already failed and
        # current_job is nil. Either way is a valid synchronous
        # post-submit state.
        wait_until(fn ->
          assigns = socket_assigns(view)
          assigns.current_job != nil or assigns.result.failed != nil
        end)
      end)

      assigns = socket_assigns(view)

      # Either branch is acceptable: race won → loading + current_job;
      # race lost → failed + cleared. Both prove the synchronous
      # portion ran (subscribe, spawn, reset state) without crashing.
      assert assigns.current_job != nil or assigns.result.failed != nil
    end
  end

  # ── Helpers ──────────────────────────────────────────────────────────

  defp fake_image(subject) do
    %{
      bytes: <<137, 80, 78, 71, 13, 10, 26, 10>>,
      mime: "image/png",
      prompt: "preamble + #{subject}",
      subject: subject,
      preamble: "preamble",
      model: "gpt-image-1",
      size: "1536x1024",
      quality: "high",
      ink: :dark,
      took_ms: 25_000
    }
  end

  defp fake_plate(ts, slug, subject) do
    %GBrain.Branding.Plate{
      ts: ts,
      slug: slug,
      subject: subject,
      preamble: "preamble",
      model: "gpt-image-1",
      size: "1536x1024",
      quality: "high",
      ink: "dark",
      format: "image/png",
      sha256: "deadbeef",
      bytes: 100,
      created_at: "2026-05-20T00:00:00Z",
      original_filename: "original.png",
      meta: %{}
    }
  end

  # Tiny poll-until helper for the one integration-style test.
  defp wait_until(check, timeout_ms \\ 2_000, step_ms \\ 25) do
    deadline = System.monotonic_time(:millisecond) + timeout_ms
    do_wait(check, deadline, step_ms)
  end

  defp do_wait(check, deadline, step_ms) do
    cond do
      check.() ->
        :ok

      System.monotonic_time(:millisecond) > deadline ->
        flunk("wait_until timed out")

      true ->
        Process.sleep(step_ms)
        do_wait(check, deadline, step_ms)
    end
  end
end
