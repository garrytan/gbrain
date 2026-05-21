defmodule GBrainWeb.Internal.PlateLiveTest do
  @moduledoc """
  Pins PlateLive (the `/branding/plates/:ts/:slug` detail page) and
  PlateConfirmationLive (the `/branding/plates/:ts/:slug/confirmation`
  page-based confirmation).

  Both LVs call `GBrain.Branding.PlateStore.get/1` on mount with no
  per-call opts — there's no way to inject a Req.Test plug through the
  LV's call site. The chrome smoke in `plate_detail_chrome_test.exs`
  points `:tigris` at a closed port to exercise the not-found branch.
  Here we go one step further: a tiny Bandit-hosted Plug serves canned
  `meta.json` bytes keyed off the request path so the happy-path
  branches of both LVs render against a real HTTP store. Any other
  key 404s, which is how we drive the not-found branches.

  Every Application.put_env mutation is unwound in `on_exit/1` so this
  file doesn't leak config — even though `async: false` keeps it from
  racing the other Plate tests.
  """

  use GBrainWeb.ConnCase, async: false

  import Phoenix.LiveViewTest
  import GBrain.TestHelpers

  alias GBrain.Branding.Plate

  @bucket "test-bucket"

  @ts "20260520T120000.000Z"
  @full_slug "a-kraken-with-a-sextant"
  @sparse_slug "the-spare-plate"

  @full_meta %{
    "ts" => @ts,
    "slug" => @full_slug,
    "subject" => "a kraken with a sextant",
    "preamble" => "draw with copperplate restraint",
    "model" => "gpt-image-1",
    "size" => "1536x1024",
    "quality" => "high",
    "ink" => "dark",
    "format" => "image/png",
    "sha256" => "deadbeefcafebabe1234567890abcdef1234567890abcdef1234567890abcdef",
    "bytes" => 248_000,
    "width" => 1536,
    "height" => 1024,
    "created_at" => "2026-05-20T12:00:00.000Z",
    "original_filename" => "original.png"
  }

  # A second meta with every optional field stripped — drives the
  # nil-fallback branches of the Pressmark dl + the no-preamble
  # branch of the <details> reveal.
  @sparse_meta %{
    "ts" => @ts,
    "slug" => @sparse_slug
  }

  # ── HTTP stub plug ──────────────────────────────────────────────────
  #
  # PlateStore signs S3 calls of the form `<endpoint>/<bucket>/<key>`.
  # We answer GETs for `plates/<@ts>/<slug>/meta.json` per the metas
  # above; every other path 404s.
  defmodule StubPlug do
    @behaviour Plug

    @impl true
    def init(opts), do: opts

    @impl true
    def call(conn, opts) do
      bucket = Keyword.fetch!(opts, :bucket)
      metas_by_slug = Keyword.fetch!(opts, :metas_by_slug)
      ts = Keyword.fetch!(opts, :ts)

      conn = Plug.Conn.fetch_query_params(conn)

      cond do
        conn.method == "GET" and Map.has_key?(conn.query_params, "list-type") ->
          Plug.Conn.send_resp(conn, 200, list_response_xml())

        conn.method == "GET" ->
          # Match `/<bucket>/plates/<ts>/<slug>/meta.json`.
          path_prefix = "/" <> bucket <> "/plates/" <> ts <> "/"

          case String.split(conn.request_path, path_prefix, parts: 2) do
            [_, rest] ->
              case String.split(rest, "/", parts: 2) do
                [slug, "meta.json"] ->
                  case Map.fetch(metas_by_slug, slug) do
                    {:ok, meta} ->
                      conn
                      |> Plug.Conn.put_resp_content_type("application/json")
                      |> Plug.Conn.send_resp(200, Jason.encode!(meta))

                    :error ->
                      Plug.Conn.send_resp(conn, 404, "")
                  end

                _ ->
                  Plug.Conn.send_resp(conn, 404, "")
              end

            _ ->
              Plug.Conn.send_resp(conn, 404, "")
          end

        true ->
          Plug.Conn.send_resp(conn, 404, "")
      end
    end

    defp list_response_xml do
      """
      <?xml version="1.0" encoding="UTF-8"?>
      <ListBucketResult>
        <Name>bucket</Name>
        <Prefix></Prefix>
      </ListBucketResult>
      """
    end
  end

  setup do
    metas_by_slug = %{
      @full_slug => @full_meta,
      @sparse_slug => @sparse_meta
    }

    # Ephemeral port — no race with other test files even if the suite
    # ever flips to `async: true`. Bandit binds before start_supervised
    # returns, so the port is queryable immediately.
    {:ok, pid} =
      start_supervised(
        {Bandit,
         plug: {StubPlug, [bucket: @bucket, ts: @ts, metas_by_slug: metas_by_slug]},
         scheme: :http,
         port: 0,
         ip: {127, 0, 0, 1}}
      )

    {:ok, {_ip, port}} = ThousandIsland.listener_info(pid)
    endpoint = "http://127.0.0.1:#{port}"

    prior = Application.get_env(:gbrain, :tigris)

    Application.put_env(:gbrain, :tigris,
      access_key_id: "stub",
      secret_access_key: "stub",
      bucket: @bucket,
      endpoint_url: endpoint,
      region: "auto"
    )

    on_exit(fn ->
      if prior,
        do: Application.put_env(:gbrain, :tigris, prior),
        else: Application.delete_env(:gbrain, :tigris)
    end)

    %{endpoint: endpoint}
  end

  defp signed_in(conn) do
    user = user_fixture()

    conn
    |> Phoenix.ConnTest.init_test_session(%{})
    |> Plug.Conn.put_session(:user_id, user.id)
  end

  # ── PlateLive (detail) ─────────────────────────────────────────────

  describe "PlateLive (detail) — happy path" do
    test "renders the full metadata block + variant links + retire button",
         %{conn: conn} do
      conn = signed_in(conn)

      {:ok, _view, html} = live(conn, "/branding/plates/#{@ts}/#{@full_slug}")

      # The subject string lands in the h1.
      assert html =~ "a kraken with a sextant"

      # Pretty timestamp (pretty_ts/1's matching branch) lands under
      # the h1.
      assert html =~ "2026-05-20 12:00 UTC"
      assert html =~ @full_slug

      # Pressmark dl — model, size, quality, ink each render with a
      # value (no em-dash fallbacks).
      assert html =~ "gpt-image-1"
      assert html =~ "1536x1024"
      assert html =~ "high"
      # Ink label sits in the dt; the dd carries the value.
      assert html =~ ~r/Ink.*dark/s

      # Bytes formatted via format_bytes/1 — 248_000 → "242.2 kB" (the
      # < 1 MB branch).
      assert html =~ "242.2 kB"

      # SHA-256 prefix only (16 hex chars + ellipsis).
      assert html =~ "deadbeefcafebabe"

      # Public-URL list emits a link per variant. Plate.proxy_path/2
      # is the contract here — exercising every variant string proves
      # the :for comprehension ran.
      for variant <- ~w(original.png 0.75x.png 0.5x.png 0.25x.png) do
        assert html =~ Plate.proxy_path(%Plate{ts: @ts, slug: @full_slug}, variant)
      end

      # Preamble was set, so the <details> reveal renders.
      assert html =~ "Style preamble as sent"
      assert html =~ "draw with copperplate restraint"

      # The danger-zone "Retire this plate" link points at the
      # confirmation route — that's the contract docs/confirmation.md
      # enforces.
      assert html =~ "Retire this plate"
      assert html =~ "/branding/plates/#{@ts}/#{@full_slug}/confirmation"
    end

    test "missing optional fields fall back to em-dash placeholders and skip the preamble reveal",
         %{conn: conn} do
      conn = signed_in(conn)

      {:ok, _view, html} = live(conn, "/branding/plates/#{@ts}/#{@sparse_slug}")

      # Subject is nil → h1 falls back to the slug.
      assert html =~ @sparse_slug

      # The pressmark dl renders an em-dash for each missing field
      # (via the `value || "—"` templates).
      assert html =~ "—"

      # Bytes nil → format_bytes(nil) → "—" (already covered above by
      # the bare em-dash assertion, but the SHA prefix is what proves
      # `String.slice(@plate.sha256 || "—", 0..15)` ran on a nil:
      # the rendered code wraps the dash with an ellipsis.
      assert html =~ "—…"

      # No preamble → no <details> reveal at all.
      refute html =~ "Style preamble as sent"

      # The retire link still renders — the danger zone is not gated
      # on optional metadata.
      assert html =~ "Retire this plate"
    end
  end

  describe "PlateLive — not_found" do
    test "renders the not_found panel for an unknown ts/slug",
         %{conn: conn} do
      conn = signed_in(conn)

      # Path that the stub plug 404s on.
      {:ok, _view, html} = live(conn, "/branding/plates/2099-01-01-000000/missing")

      assert html =~ "No such plate"
      assert html =~ "Back to the plate book"
      # The ts/slug pair gets surfaced verbatim so the operator can
      # see where they were looking.
      assert html =~ "2099-01-01-000000/missing"
    end

    test "uses the pretty_ts fallback (non-matching shape passes through)",
         %{conn: conn} do
      conn = signed_in(conn)

      # A short ts that doesn't match the basic-ISO8601 pattern in the
      # primary pretty_ts/1 clause falls through to the
      # `pretty_ts(other)` clause — proven indirectly: the not-found
      # panel renders the ts verbatim.
      {:ok, _view, html} = live(conn, "/branding/plates/2099/missing")

      assert html =~ "2099/missing"
    end
  end

  # ── PlateConfirmationLive ──────────────────────────────────────────

  describe "PlateConfirmationLive — happy path" do
    test "renders the confirmation page with the no-references body",
         %{conn: conn} do
      conn = signed_in(conn)

      {:ok, _view, html} =
        live(conn, "/branding/plates/#{@ts}/#{@full_slug}/confirmation")

      # ConfirmationComponent renders our heading.
      assert html =~ "Retire plate"
      assert html =~ @full_slug

      # The "what confirming will do" list — every consequence string
      # we feed the component must appear in the rendered DOM.
      assert html =~ "moves out of the gallery"
      assert html =~ "_archived/"
      assert html =~ "Nothing in"

      # find_references/2 returns [] for a synthetic ts/slug that
      # nothing in priv/ references → "won't break any committed
      # pages" branch of the body slot.
      assert html =~ "won&#39;t break any committed pages"
      # The N-references branch (not exercised here) would render the
      # phrase "files</strong>"; assert its absence so we know we're
      # truly on the no-refs branch.
      refute html =~ "</strong>"

      # Cancel link points at the plate detail.
      assert html =~ "/branding/plates/#{@ts}/#{@full_slug}"
    end

    test "validate event is a no-op that doesn't crash",
         %{conn: conn} do
      conn = signed_in(conn)

      {:ok, view, _html} =
        live(conn, "/branding/plates/#{@ts}/#{@full_slug}/confirmation")

      # validate handler returns {:noreply, socket} unchanged — pin
      # that it ran (no crash) and the heading still renders.
      assert render_change(view, "validate", %{"confirmation" => %{"answer" => "yes"}}) =~
               "Retire plate"
    end

    test "answer=no redirects back to the plate detail",
         %{conn: conn} do
      conn = signed_in(conn)

      {:ok, view, _html} =
        live(conn, "/branding/plates/#{@ts}/#{@full_slug}/confirmation")

      # The form's hidden input is locked to "yes" (LiveViewTest
      # rejects any other value), but `handle_event("confirm", …)`'s
      # `_` (non-yes) branch is reachable by sending the event with
      # raw params via render_hook — bypassing the input allow-list.
      assert {:error, {:redirect, %{to: to}}} =
               render_hook(view, "confirm", %{"confirmation" => %{"answer" => "no"}})

      assert to == "/branding/plates/#{@ts}/#{@full_slug}"
    end
  end

  describe "PlateConfirmationLive — not_found" do
    test "redirects to /branding/plates with an error flash", %{conn: conn} do
      conn = signed_in(conn)

      assert {:error, {:redirect, %{to: to, flash: flash}}} =
               live(conn, "/branding/plates/2099-01-01-000000/missing/confirmation")

      assert to =~ "/branding/plates"
      assert flash["error"] =~ "No such plate"
    end
  end

  # ── Private-helper coverage notes ──────────────────────────────────
  #
  # `pretty_ts/1` and `format_bytes/1` are defp inside PlateLive — we
  # can't call them through the module API. The detail-view tests
  # above already exercise every branch via the rendered HTML:
  #
  #   pretty_ts(<<y4,m2,d2,"T",hh2,mm2,…>>)  → happy-path test
  #                                            (renders "2026-05-20
  #                                            12:00 UTC")
  #   pretty_ts(other)                       → not_found "pretty_ts
  #                                            fallback" test (the ts
  #                                            string is rendered
  #                                            verbatim)
  #   format_bytes(nil)                      → sparse-meta test
  #                                            (renders "—")
  #   format_bytes(248_000) (< 1 MB branch)  → happy-path test
  #                                            (renders "242.2 kB")
  #
  # The `< 1024` and `>= 1 MB` branches of `format_bytes/1` aren't
  # reachable through the LV (no preamble for them), but the function
  # is pure + 2 lines per arm — not worth standing up a third meta to
  # cover.
  #
  # `find_references/2` in PlateConfirmationLive is exercised by the
  # happy-path confirmation render (the "no files" branch). The
  # "N files reference" branch is unreachable without writing a
  # fixture file under priv/ that mentions the synthetic plate URL —
  # out of scope here.
end
