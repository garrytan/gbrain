defmodule GBrainWeb.Internal.PlatesGalleryLiveTest do
  @moduledoc """
  Pins `PlatesGalleryLive` (the `/branding/plates` index page).

  The LV calls `GBrain.Branding.PlateStore.list_plates/1` at mount with
  no per-call opts — there's no way to thread a `Req.Test` plug through
  the LV's call site. We stand up a tiny Bandit-hosted plug that speaks
  enough S3-list XML to walk:

      plates/ (delimiter: "/")         → CommonPrefixes of ts/
      plates/<ts>/ (delimiter: "/")    → CommonPrefixes of slug/
      plates/<ts>/<slug>/meta.json     → 200 JSON
      anything else                    → 404

  The `unreachable_bucket?` disambiguation in the LV re-runs
  `PlateStore.list("plates/", max_keys: 1)`, which goes through the same
  endpoint — so the same stub answers both calls.

  The chrome smoke in `plate_chrome_test.exs` already covers the
  "bucket unreachable" failure shape (closed port → load_error=true).
  This file pins the populated + empty-reachable branches.
  """

  use GBrainWeb.ConnCase, async: false

  import Phoenix.LiveViewTest
  import GBrain.TestHelpers

  @bucket "test-bucket"

  # Two plates, both at distinct ISO-basic timestamps. The LV sorts
  # ts-prefixes :desc (newest first), so the kraken (later ts) should
  # render before the owl.
  @ts_kraken "20260520T120000.000Z"
  @ts_owl "20260518T090000.000Z"

  @kraken_meta %{
    "ts" => @ts_kraken,
    "slug" => "a-kraken-with-a-sextant",
    "subject" => "a kraken with a sextant",
    "preamble" => "draw with copperplate restraint",
    "model" => "gpt-image-1",
    "size" => "1536x1024",
    "format" => "image/png",
    "sha256" => "deadbeefcafebabe1234567890abcdef1234567890abcdef1234567890abcdef",
    "bytes" => 248_000,
    "created_at" => "2026-05-20T12:00:00.000Z"
  }

  # Owl meta has no `subject` — exercises the `plate.subject || plate.slug`
  # nil-fallback branch of the row template.
  @owl_meta %{
    "ts" => @ts_owl,
    "slug" => "an-owl-with-a-compass"
  }

  # A plate whose ts doesn't match the basic-ISO8601 shape (`<8d>T<6d>…`)
  # forces `pretty_ts/1` into its fallback clause (the second defp).
  @ts_oddball "weird-ts"

  @oddball_meta %{
    "ts" => @ts_oddball,
    "slug" => "a-broken-clock",
    "subject" => "a broken clock"
  }

  # ── HTTP stub plug ─────────────────────────────────────────────────
  #
  # Speaks just enough S3 XML to drive `list_plates/1`'s walk. The
  # state map is `%{ts_prefix => [slug_prefix, ...]}`, plus the meta
  # map keyed by `plates/<ts>/<slug>/meta.json`.
  defmodule StubPlug do
    @behaviour Plug

    @impl true
    def init(opts), do: opts

    @impl true
    def call(conn, opts) do
      bucket = Keyword.fetch!(opts, :bucket)
      tree = Keyword.fetch!(opts, :tree)
      metas = Keyword.fetch!(opts, :metas)

      conn = Plug.Conn.fetch_query_params(conn)

      cond do
        # ─ List request (list-type=2). The path is `/<bucket>/` for
        # all list calls; we key the response off the `prefix` and
        # `delimiter` query params.
        conn.method == "GET" and Map.has_key?(conn.query_params, "list-type") ->
          prefix = conn.query_params["prefix"]
          delimiter = conn.query_params["delimiter"]

          send_list(conn, prefix, delimiter, tree)

        # ─ Object GET — only `meta.json`s are exercised by the LV.
        conn.method == "GET" ->
          # Strip `/<bucket>/` prefix to recover the bucket key.
          path_prefix = "/" <> bucket <> "/"

          case String.split(conn.request_path, path_prefix, parts: 2) do
            [_, key] ->
              case Map.fetch(metas, key) do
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

        true ->
          Plug.Conn.send_resp(conn, 404, "")
      end
    end

    # `plates/` + delimiter → emit ts-level CommonPrefixes.
    # `plates/<ts>/` + delimiter → emit slug-level CommonPrefixes.
    # Anything else → empty list (matches the LV's "no plates" branch).
    defp send_list(conn, prefix, delimiter, tree)
         when is_binary(prefix) and is_binary(delimiter) do
      prefixes =
        cond do
          prefix == "plates/" ->
            Map.keys(tree)

          Map.has_key?(tree, prefix) ->
            Map.fetch!(tree, prefix)

          true ->
            []
        end

      conn
      |> Plug.Conn.put_resp_content_type("application/xml")
      |> Plug.Conn.send_resp(200, list_xml(prefix, prefixes, delimiter))
    end

    # No delimiter — used by `unreachable_bucket?/0` (max_keys: 1, no
    # delimiter set). Returning a valid empty ListBucketResult is enough
    # to flip the LV from "bucket couldn't be reached" to "bucket is
    # empty."
    defp send_list(conn, prefix, nil, _tree) do
      conn
      |> Plug.Conn.put_resp_content_type("application/xml")
      |> Plug.Conn.send_resp(200, list_xml(prefix || "", [], nil))
    end

    defp list_xml(prefix, prefixes, delimiter) do
      delim_block = if delimiter, do: "<Delimiter>#{delimiter}</Delimiter>", else: ""

      cp =
        prefixes
        |> Enum.map(fn p -> "<CommonPrefixes><Prefix>#{p}</Prefix></CommonPrefixes>" end)
        |> Enum.join("\n")

      """
      <?xml version="1.0" encoding="UTF-8"?>
      <ListBucketResult>
        <Name>test-bucket</Name>
        <Prefix>#{prefix}</Prefix>
        #{delim_block}
        #{cp}
      </ListBucketResult>
      """
    end
  end

  defp start_stub(tree, metas) do
    {:ok, pid} =
      start_supervised(
        {Bandit,
         plug: {StubPlug, [bucket: @bucket, tree: tree, metas: metas]},
         scheme: :http,
         port: 0,
         ip: {127, 0, 0, 1}}
      )

    {:ok, {_ip, port}} = ThousandIsland.listener_info(pid)
    "http://127.0.0.1:#{port}"
  end

  defp put_tigris(endpoint) do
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
  end

  defp signed_in(conn) do
    user = user_fixture()

    conn
    |> Phoenix.ConnTest.init_test_session(%{})
    |> Plug.Conn.put_session(:user_id, user.id)
  end

  # ── Populated gallery ─────────────────────────────────────────────

  describe "populated gallery" do
    setup do
      # Two ts prefixes, one slug each — enough to exercise the :for
      # comprehension + both pretty_ts branches via the third oddball
      # plate.
      tree = %{
        "plates/#{@ts_kraken}/" => ["plates/#{@ts_kraken}/a-kraken-with-a-sextant/"],
        "plates/#{@ts_owl}/" => ["plates/#{@ts_owl}/an-owl-with-a-compass/"],
        "plates/#{@ts_oddball}/" => ["plates/#{@ts_oddball}/a-broken-clock/"]
      }

      metas = %{
        "plates/#{@ts_kraken}/a-kraken-with-a-sextant/meta.json" => @kraken_meta,
        "plates/#{@ts_owl}/an-owl-with-a-compass/meta.json" => @owl_meta,
        "plates/#{@ts_oddball}/a-broken-clock/meta.json" => @oddball_meta
      }

      endpoint = start_stub(tree, metas)
      put_tigris(endpoint)
      :ok
    end

    test "renders one card per plate, newest first", %{conn: conn} do
      conn = signed_in(conn)

      {:ok, _view, html} = live(conn, "/branding/plates")

      # Chrome from the gallery template — eyebrow + h1 + back link.
      assert html =~ "Press plates"
      assert html =~ "The plate book"
      assert html =~ "Back to brand"

      # Plate-count copy. Three plates means the `plate(s?)` plural
      # branch (`else: "plates"`) is the one that renders.
      assert html =~ "3 plates"
      refute html =~ "3 plate "

      # Each plate's subject (or slug fallback) lands in the figcaption.
      assert html =~ "a kraken with a sextant"
      # Owl meta has no subject → falls back to the slug.
      assert html =~ "an-owl-with-a-compass"

      # The detail link for each plate goes to /branding/plates/<ts>/<slug>.
      assert html =~ "/branding/plates/#{@ts_kraken}/a-kraken-with-a-sextant"
      assert html =~ "/branding/plates/#{@ts_owl}/an-owl-with-a-compass"

      # Thumbnails come from the proxy at `0.25x.png`. One match per
      # plate is enough to prove the variant string is wired through.
      assert html =~ "/branding/plates/#{@ts_kraken}/a-kraken-with-a-sextant/0.25x.png"

      # Newest-first ordering: the kraken (2026-05-20) precedes the owl
      # (2026-05-18) in the rendered HTML.
      kraken_at = :binary.match(html, "a-kraken-with-a-sextant") |> elem(0)
      owl_at = :binary.match(html, "an-owl-with-a-compass") |> elem(0)
      assert kraken_at < owl_at

      # `pretty_ts/1` happy-path: ISO-basic ts gets a human-friendly
      # render. 20260520T120000.000Z → "2026-05-20 12:00 UTC".
      assert html =~ "2026-05-20 12:00 UTC"
      # The owl's pretty_ts also renders.
      assert html =~ "2026-05-18 09:00 UTC"

      # `pretty_ts/1` fallback clause: an oddball ts (doesn't match the
      # `<y4,m2,d2,T,…>` binary pattern) renders verbatim.
      assert html =~ @ts_oddball

      # The empty/error states do NOT render when there are plates.
      refute html =~ "Nothing struck yet."
      refute html =~ "Couldn&#39;t reach press plates."
    end

    test "the 'pull a new proof' CTA points at the workshop", %{conn: conn} do
      conn = signed_in(conn)

      {:ok, _view, html} = live(conn, "/branding/plates")

      assert html =~ "Pull a new proof"
      assert html =~ "/branding/plates/new"
    end
  end

  # ── Singular vs plural copy ───────────────────────────────────────

  describe "singular plate count" do
    setup do
      # Only one plate → exercises the `length(@plates) == 1` branch
      # which renders "plate" (singular) instead of "plates".
      tree = %{
        "plates/#{@ts_kraken}/" => ["plates/#{@ts_kraken}/a-kraken-with-a-sextant/"]
      }

      metas = %{
        "plates/#{@ts_kraken}/a-kraken-with-a-sextant/meta.json" => @kraken_meta
      }

      endpoint = start_stub(tree, metas)
      put_tigris(endpoint)
      :ok
    end

    test "renders '1 plate' (singular)", %{conn: conn} do
      conn = signed_in(conn)

      {:ok, _view, html} = live(conn, "/branding/plates")

      # The template emits "{count} {plate|plates}." — Phoenix collapses
      # the whitespace around the interpolation when it renders, so on
      # the wire it lands as "1 plate." (singular branch of `if ==
      # 1`). The "1 plates." form (would-be plural-branch typo) must
      # NOT appear.
      assert html =~ "1 plate."
      refute html =~ "1 plates."
    end
  end

  # ── Empty but reachable bucket ────────────────────────────────────

  describe "empty bucket (reachable)" do
    setup do
      # No ts prefixes → `list_plates` succeeds with [].
      # `unreachable_bucket?` re-runs `list/2` against the same stub,
      # which returns 200 → false. The LV picks the empty_state branch.
      endpoint = start_stub(%{}, %{})
      put_tigris(endpoint)
      :ok
    end

    test "renders the empty_state and not the error_state", %{conn: conn} do
      conn = signed_in(conn)

      {:ok, _view, html} = live(conn, "/branding/plates")

      # Empty-state copy.
      assert html =~ "Nothing struck yet."
      assert html =~ "Pull a proof in the workshop"
      assert html =~ "Open the workshop"

      # Plate count reads "0 plates" — plural branch.
      assert html =~ "0 plates"

      # Error state must not show: `unreachable_bucket?` returned false
      # because the second list/2 call succeeded.
      refute html =~ "Couldn&#39;t reach press plates."
      refute html =~ "bucket didn&#39;t answer"
    end
  end
end
