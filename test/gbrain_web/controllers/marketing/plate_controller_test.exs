defmodule GBrainWeb.Marketing.PlateControllerTest do
  @moduledoc """
  The input-validation gate on `/branding/plates/:ts/:slug/:variant`,
  plus the bucket-talking branches (serve_existing / serve_scaled).

  ## Input validation

  Anything that fails `valid_ts?` / `valid_slug?` / the variant
  allow-list returns 404 *before* touching the bucket. Lock these
  predicates down via the controller's public surface — the values
  are concatenated into bucket keys and tmp filenames, so the
  controller is the chokepoint preventing path escape.

  ## Bucket branches

  The remaining describe blocks point `:gbrain, :tigris` at a fake
  S3 endpoint (either a closed port for transport errors, or a real
  Bandit server returning canned bytes / 404 / 500). That exercises
  the controller branches that depend on the bucket layer's reply:

    * 200  → serve_existing happy path with cache-control header
    * 404  → controller returns 404 (distinct from input-validation 404)
    * 500  → controller returns 502 (upstream-error mapping)
    * closed port → transport error → 502

  We deliberately don't exercise the variant-generation branch
  (`generate_and_serve`) — it calls `Mogrify.identify/1` which
  requires ImageMagick on the host, and CI doesn't install it.
  The 1.0 short-circuit in `serve_scaled` (1x.png and 1.0x.png) is
  in scope because it routes straight back through `serve_existing`
  without touching mogrify.
  """

  use GBrainWeb.ConnCase, async: false

  describe "input-validation 404 paths" do
    test "rejects a malformed timestamp", %{conn: conn} do
      # Valid: 20260520T123456Z. Junk: not-a-ts
      conn = get(conn, "/branding/plates/not-a-ts/foo/original.png")
      assert response(conn, 404) =~ "not found"
    end

    test "rejects a timestamp with wrong length", %{conn: conn} do
      conn = get(conn, "/branding/plates/2026T010101Z/foo/original.png")
      assert response(conn, 404)
    end

    test "rejects a slug with uppercase letters", %{conn: conn} do
      conn = get(conn, "/branding/plates/20260520T010101Z/Has-Caps/original.png")
      assert response(conn, 404)
    end

    test "rejects a slug starting with a hyphen", %{conn: conn} do
      conn = get(conn, "/branding/plates/20260520T010101Z/-leading-hyphen/original.png")
      assert response(conn, 404)
    end

    test "rejects a slug ending with a hyphen", %{conn: conn} do
      conn = get(conn, "/branding/plates/20260520T010101Z/trailing-hyphen-/original.png")
      assert response(conn, 404)
    end

    test "path-escape attempts are rejected upstream (Plug.Static) before reaching us" do
      # A `..%2F..` in the URL is caught earlier in the pipeline by
      # Plug.Static — by the time the controller's regex would
      # examine the slug, the request has been rejected with an
      # `InvalidPathError`. Both layers protect: pin the outer one
      # as the actual chokepoint to document that.
      conn = build_conn()

      assert_raise Plug.Static.InvalidPathError, fn ->
        get(conn, "/branding/plates/20260520T010101Z/..%2F..%2Fevil/original.png")
      end
    end

    test "rejects a variant outside the allow-list", %{conn: conn} do
      # 999x.png isn't in the @scale_variants map — a free-form
      # ?scale= would have been a DoS path on the resize step.
      conn = get(conn, "/branding/plates/20260520T010101Z/valid-slug/999x.png")
      assert response(conn, 404)
    end

    test "rejects WxH-style variants (the removed crop-fill path)", %{conn: conn} do
      # The previous incarnation accepted `1024x1024.png` and crop-
      # filled. Removed entirely. The 404 pin makes a regression
      # obvious.
      conn = get(conn, "/branding/plates/20260520T010101Z/valid-slug/1024x1024.png")
      assert response(conn, 404)
    end
  end

  describe "serve_existing with a closed-port bucket" do
    # The cheapest way to drive the transport-error branch: point
    # :tigris at 127.0.0.1:1 (closed). Req fails to dial, PlateStore
    # returns {:error, {:transport_error, _}}, the controller maps
    # that to 502. No fake server needed.
    setup do
      prior = Application.get_env(:gbrain, :tigris)

      Application.put_env(:gbrain, :tigris,
        access_key_id: "stub",
        secret_access_key: "stub",
        bucket: "stub-bucket",
        endpoint_url: "http://127.0.0.1:1",
        region: "auto"
      )

      on_exit(fn ->
        if prior do
          Application.put_env(:gbrain, :tigris, prior)
        else
          Application.delete_env(:gbrain, :tigris)
        end
      end)

      :ok
    end

    test "original.png with unreachable bucket returns 502", %{conn: conn} do
      conn = get(conn, "/branding/plates/20260520T010101Z/valid-slug/original.png")
      assert response(conn, 502) =~ "upstream error"
    end

    test "1x.png with unreachable bucket also returns 502", %{conn: conn} do
      # The 1.0 short-circuit in serve_scaled routes back through
      # serve_existing on the original key — same 502 mapping.
      conn = get(conn, "/branding/plates/20260520T010101Z/valid-slug/1x.png")
      assert response(conn, 502) =~ "upstream error"
    end

    test "1.0x.png alias also routes through serve_existing", %{conn: conn} do
      # Same 1.0 short-circuit, written with the explicit ".0".
      conn = get(conn, "/branding/plates/20260520T010101Z/valid-slug/1.0x.png")
      assert response(conn, 502) =~ "upstream error"
    end
  end

  describe "serve_existing + serve_scaled against a fake S3 endpoint" do
    # A tiny Bandit server stands in for Tigris. Tests configure
    # responses per-key via an Agent so we can pin each controller
    # branch without coordinating across separate fixtures.
    #
    # The fake_s3_plug strips the leading /bucket-name/ from the
    # path so the Agent stores keys the same way the controller
    # composes them via PlateStore.plate_key/3.

    setup do
      {bandit_pid, port} = start_fake_s3!()

      prior = Application.get_env(:gbrain, :tigris)

      Application.put_env(:gbrain, :tigris,
        access_key_id: "stub",
        secret_access_key: "stub",
        bucket: "stub-bucket",
        endpoint_url: "http://127.0.0.1:#{port}",
        region: "auto"
      )

      on_exit(fn ->
        if prior do
          Application.put_env(:gbrain, :tigris, prior)
        else
          Application.delete_env(:gbrain, :tigris)
        end

        if Process.alive?(bandit_pid), do: Process.exit(bandit_pid, :shutdown)
      end)

      :ok
    end

    test "serve_existing 200: original.png returns bytes with immutable cache-control",
         %{conn: conn} do
      put_object("plates/20260520T010101Z/has-bytes/original.png", "PNGBYTES", 200)

      conn = get(conn, "/branding/plates/20260520T010101Z/has-bytes/original.png")

      assert response(conn, 200) == "PNGBYTES"
      assert get_resp_header(conn, "cache-control") == ["public, max-age=31536000, immutable"]
      assert get_resp_header(conn, "content-type") == ["image/png; charset=utf-8"]
    end

    test "serve_existing 404: bucket misses → controller 404 (not the input-validation 404)",
         %{conn: conn} do
      # No object configured in the Agent → fake S3 returns 404 →
      # PlateStore returns {:error, :not_found} → controller 404.
      conn = get(conn, "/branding/plates/20260520T010101Z/missing-slug/original.png")

      assert response(conn, 404) =~ "not found"
    end

    test "serve_existing 500-from-bucket → controller 502", %{conn: conn} do
      put_object("plates/20260520T010101Z/broken/original.png", "{\"err\":1}", 500)

      conn = get(conn, "/branding/plates/20260520T010101Z/broken/original.png")

      assert response(conn, 502) =~ "upstream error"
    end

    test "1x.png hits the 1.0 short-circuit and serves the original bytes",
         %{conn: conn} do
      # serve_scaled(_, _, _, 1.0) delegates straight to
      # serve_existing on the original.png key — the bucket should
      # see exactly one GET for original.png and never a request
      # for 1x.png.
      put_object("plates/20260520T010101Z/one-x/original.png", "ORIGINAL", 200)

      conn = get(conn, "/branding/plates/20260520T010101Z/one-x/1x.png")

      assert response(conn, 200) == "ORIGINAL"
      assert get_resp_header(conn, "cache-control") == ["public, max-age=31536000, immutable"]

      # Belt-and-suspenders: the bucket only saw the original-key GET.
      assert request_paths_for_method("GET") |> Enum.any?(&String.ends_with?(&1, "/original.png"))

      refute request_paths_for_method("GET")
             |> Enum.any?(&String.ends_with?(&1, "/1x.png"))
    end

    test "serve_scaled 500-from-bucket on the variant key → controller 502",
         %{conn: conn} do
      # serve_scaled first GETs the variant key. A 500 there is
      # neither :ok nor :not_found — it hits the generic error
      # branch that calls send_502. We don't put an original
      # because the controller should bail before fetching it.
      put_object("plates/20260520T010101Z/scaled-err/0.5x.png", "broken", 500)

      conn = get(conn, "/branding/plates/20260520T010101Z/scaled-err/0.5x.png")

      assert response(conn, 502) =~ "upstream error"
    end
  end

  # ── Fake-S3 helpers ──────────────────────────────────────────────

  # Module-attribute Agent name so the Bandit plug (which runs in a
  # different process) and the test process see the same store.
  @s3_agent :plate_controller_test_fake_s3

  defp start_fake_s3! do
    # Reset the Agent state per setup. If it's already up from a
    # prior test run in the same suite, just clear it.
    case Process.whereis(@s3_agent) do
      nil ->
        {:ok, _} = Agent.start_link(fn -> %{objects: %{}, requests: []} end, name: @s3_agent)

      _ ->
        Agent.update(@s3_agent, fn _ -> %{objects: %{}, requests: []} end)
    end

    {:ok, pid} =
      Bandit.start_link(
        plug: {__MODULE__, []},
        scheme: :http,
        ip: {127, 0, 0, 1},
        port: 0,
        startup_log: false
      )

    {:ok, {_addr, port}} = ThousandIsland.listener_info(pid)
    {pid, port}
  end

  defp put_object(key, body, status) do
    Agent.update(@s3_agent, fn state ->
      put_in(state, [:objects, key], {status, body})
    end)
  end

  defp request_paths_for_method(method) do
    Agent.get(@s3_agent, fn state ->
      state.requests
      |> Enum.filter(fn {m, _path} -> m == method end)
      |> Enum.map(fn {_m, path} -> path end)
    end)
  end

  # ── Plug entry points (Bandit invokes these) ────────────────────

  @doc false
  def init(opts), do: opts

  @doc false
  def call(conn, _opts) do
    # Strip the leading "/stub-bucket/" so the key matches what
    # PlateStore.plate_key/3 produces: "plates/<ts>/<slug>/<file>".
    key =
      case conn.request_path do
        "/stub-bucket/" <> rest -> rest
        "/" <> rest -> rest
      end

    Agent.update(@s3_agent, fn state ->
      %{state | requests: state.requests ++ [{conn.method, conn.request_path}]}
    end)

    state = Agent.get(@s3_agent, & &1)

    case Map.fetch(state.objects, key) do
      {:ok, {status, body}} ->
        conn
        |> Plug.Conn.put_resp_content_type("image/png")
        |> Plug.Conn.send_resp(status, body)

      :error ->
        Plug.Conn.send_resp(conn, 404, "")
    end
  end
end
