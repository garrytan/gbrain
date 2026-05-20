defmodule GBrain.Infra.Adapters.FlyHTTPTest do
  @moduledoc """
  HTTP-layer coverage for the Fly adapter via `Req.Test` stubs. Each
  test installs its own inline handler — no shared fake Fly server.
  We're verifying: the wire shape we send Fly, and the response
  shapes we accept back.

  Pure helpers (snapshot_from_machine, parse_machine_health,
  build_create_machine_body, etc.) are tested in `fly_test.exs`.
  """

  use ExUnit.Case, async: false

  alias GBrain.Infra.Adapters.Fly

  setup do
    prior_fly = Application.get_env(:gbrain, :fly, [])

    Application.put_env(
      :gbrain,
      :fly,
      Keyword.merge(prior_fly, api_token: "fly_test_token", org_slug: "gbrain", region: "ord")
    )

    Application.put_env(:gbrain, :fly_req_opts, plug: {Req.Test, __MODULE__})

    on_exit(fn ->
      Application.put_env(:gbrain, :fly, prior_fly)
      Application.delete_env(:gbrain, :fly_req_opts)
    end)

    :ok
  end

  defp stub_fly(handler), do: Req.Test.stub(__MODULE__, handler)

  defp send_json(conn, status, body) do
    conn
    |> Plug.Conn.put_resp_header("content-type", "application/json")
    |> Plug.Conn.resp(status, Jason.encode!(body))
  end

  # ── destroy_machine ─────────────────────────────────────────────

  describe "destroy_machine/2" do
    test "DELETE with force=true → :ok" do
      stub_fly(fn conn ->
        assert conn.method == "DELETE"
        assert conn.request_path == "/v1/apps/gbrain-app-42/machines/abc123"
        assert conn.query_string =~ "force=true"
        send_json(conn, 200, %{"ok" => true})
      end)

      assert :ok = Fly.destroy_machine("abc123", app_name: "gbrain-app-42")
    end

    test "404 collapses to :ok — idempotent already-destroyed retry" do
      stub_fly(fn conn -> send_json(conn, 404, %{"error" => "not found"}) end)

      assert :ok = Fly.destroy_machine("abc123", app_name: "gbrain-app-42")
    end

    test "5xx surfaces as {:error, _}" do
      stub_fly(fn conn -> send_json(conn, 500, %{"error" => "boom"}) end)

      assert {:error, _} = Fly.destroy_machine("abc123", app_name: "gbrain-app-42")
    end
  end

  # ── destroy_volume ──────────────────────────────────────────────

  describe "destroy_volume/2" do
    test "DELETE → :ok" do
      stub_fly(fn conn ->
        assert conn.method == "DELETE"
        assert conn.request_path == "/v1/apps/gbrain-app-42/volumes/vol_xyz"
        send_json(conn, 200, %{"ok" => true})
      end)

      assert :ok = Fly.destroy_volume("vol_xyz", app_name: "gbrain-app-42")
    end

    test "404 collapses to :ok" do
      stub_fly(fn conn -> send_json(conn, 404, %{}) end)
      assert :ok = Fly.destroy_volume("vol_xyz", app_name: "gbrain-app-42")
    end

    test "5xx surfaces as {:error, _}" do
      stub_fly(fn conn -> send_json(conn, 503, %{}) end)
      assert {:error, _} = Fly.destroy_volume("vol_xyz", app_name: "gbrain-app-42")
    end
  end

  # ── destroy_app ─────────────────────────────────────────────────

  describe "destroy_app/1" do
    test "DELETE force=true → :ok" do
      stub_fly(fn conn ->
        assert conn.method == "DELETE"
        assert conn.request_path == "/v1/apps/gbrain-app-42"
        assert conn.query_string =~ "force=true"
        send_json(conn, 200, %{"ok" => true})
      end)

      assert :ok = Fly.destroy_app(app_name: "gbrain-app-42")
    end

    test "404 collapses to :ok" do
      stub_fly(fn conn -> send_json(conn, 404, %{}) end)
      assert :ok = Fly.destroy_app(app_name: "gbrain-app-42")
    end

    test "refuses control-plane apps via Safety check" do
      # Tested without a stub — Safety raises before HTTP is called.
      assert_raise RuntimeError, ~r/control-plane app/, fn ->
        Fly.destroy_app(app_name: "gbrain-staging")
      end
    end
  end

  # ── get_status ──────────────────────────────────────────────────

  describe "get_status/2" do
    test "maps Fly's state strings to our atom vocabulary" do
      mappings = [
        {"started", :started},
        {"stopped", :stopped},
        {"failed", :failed},
        {"destroyed", :missing},
        {"destroying", :missing}
      ]

      for {fly_state, expected_atom} <- mappings do
        stub_fly(fn conn ->
          assert conn.method == "GET"
          send_json(conn, 200, %{"state" => fly_state})
        end)

        assert {:ok, ^expected_atom} = Fly.get_status("m1", app_name: "gbrain-app-42")
      end
    end

    test "unknown state string falls back to :failed (conservative)" do
      # An unrecognized state from Fly is treated as failed rather than
      # silently optimistic — better to alert + investigate than to
      # report :healthy for a state we don't understand.
      stub_fly(fn conn -> send_json(conn, 200, %{"state" => "something-fly-just-added"}) end)
      assert {:ok, :failed} = Fly.get_status("m1", app_name: "gbrain-app-42")
    end

    test "404 → {:ok, :missing}" do
      stub_fly(fn conn -> send_json(conn, 404, %{}) end)
      assert {:ok, :missing} = Fly.get_status("m1", app_name: "gbrain-app-42")
    end

    test "5xx surfaces {:error, _}" do
      stub_fly(fn conn -> send_json(conn, 502, %{}) end)
      assert {:error, _} = Fly.get_status("m1", app_name: "gbrain-app-42")
    end
  end

  # ── inspect_machine ─────────────────────────────────────────────

  describe "inspect_machine/2" do
    test "returns a normalized snapshot from the Fly machine payload" do
      stub_fly(fn conn ->
        assert conn.method == "GET"
        assert conn.request_path == "/v1/apps/gbrain-app-42/machines/m1"

        send_json(conn, 200, %{
          "state" => "started",
          "config" => %{"image" => "registry.fly.io/runtime:latest"},
          "image_ref" => %{"digest" => "sha256:abc"},
          "events" => []
        })
      end)

      assert {:ok,
              %{
                state: :started,
                image_ref: "registry.fly.io/runtime:latest",
                image_digest: "sha256:abc"
              }} = Fly.inspect_machine("m1", app_name: "gbrain-app-42")
    end

    test "404 returns a :missing snapshot rather than erroring (idempotent reads)" do
      stub_fly(fn conn -> send_json(conn, 404, %{}) end)

      assert {:ok, %{state: :missing, image_ref: nil}} =
               Fly.inspect_machine("ghost", app_name: "gbrain-app-42")
    end

    test "5xx surfaces {:error, _}" do
      stub_fly(fn conn -> send_json(conn, 502, %{}) end)
      assert {:error, _} = Fly.inspect_machine("m1", app_name: "gbrain-app-42")
    end
  end

  # ── machine_health ──────────────────────────────────────────────

  describe "machine_health/2" do
    test "translates Fly's healthcheck status into our atom verdict" do
      stub_fly(fn conn ->
        assert conn.method == "GET"

        send_json(conn, 200, %{
          "checks" => [
            %{"name" => "http", "status" => "passing"}
          ]
        })
      end)

      assert {:ok, :healthy} = Fly.machine_health("m1", app_name: "gbrain-app-42")
    end

    test "404 → {:ok, :unknown}" do
      stub_fly(fn conn -> send_json(conn, 404, %{}) end)
      assert {:ok, :unknown} = Fly.machine_health("m1", app_name: "gbrain-app-42")
    end

    test "5xx surfaces {:error, _}" do
      stub_fly(fn conn -> send_json(conn, 500, %{}) end)
      assert {:error, _} = Fly.machine_health("m1", app_name: "gbrain-app-42")
    end
  end

  # ── start / stop / restart ──────────────────────────────────────

  describe "lifecycle verbs" do
    test "start_machine POSTs /start" do
      stub_fly(fn conn ->
        assert conn.method == "POST"
        assert conn.request_path == "/v1/apps/gbrain-app-42/machines/m1/start"
        send_json(conn, 200, %{"ok" => true})
      end)

      assert :ok = Fly.start_machine("m1", app_name: "gbrain-app-42")
    end

    test "stop_machine POSTs /stop" do
      stub_fly(fn conn ->
        assert conn.method == "POST"
        assert conn.request_path == "/v1/apps/gbrain-app-42/machines/m1/stop"
        send_json(conn, 200, %{"ok" => true})
      end)

      assert :ok = Fly.stop_machine("m1", app_name: "gbrain-app-42")
    end

    test "restart_machine POSTs /restart" do
      stub_fly(fn conn ->
        assert conn.method == "POST"
        assert conn.request_path == "/v1/apps/gbrain-app-42/machines/m1/restart"
        send_json(conn, 200, %{"ok" => true})
      end)

      assert :ok = Fly.restart_machine("m1", app_name: "gbrain-app-42")
    end

    test "lifecycle errors surface" do
      stub_fly(fn conn -> send_json(conn, 503, %{"error" => "down"}) end)
      assert {:error, _} = Fly.start_machine("m1", app_name: "gbrain-app-42")
    end
  end

  # ── list_org_apps ───────────────────────────────────────────────

  describe "list_org_apps/0" do
    test "returns the data list from /v1/apps" do
      stub_fly(fn conn ->
        assert conn.method == "GET"
        assert conn.request_path == "/v1/apps"

        send_json(conn, 200, %{
          "apps" => [%{"name" => "gbrain-app-1"}, %{"name" => "gbrain-app-2"}]
        })
      end)

      assert {:ok, [%{"name" => "gbrain-app-1"}, %{"name" => "gbrain-app-2"}]} =
               Fly.list_org_apps()
    end

    test "errors surface" do
      stub_fly(fn conn -> send_json(conn, 500, %{}) end)
      assert {:error, _} = Fly.list_org_apps()
    end
  end
end
