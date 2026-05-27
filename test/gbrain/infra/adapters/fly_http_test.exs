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

  # ── update_volume ───────────────────────────────────────────────

  describe "update_volume/2 — snapshot retention back-fill" do
    test "PUTs the new retention when the current value differs" do
      # The fleet-wide enabler reads-then-writes so re-runs against an
      # already-set volume don't spam Fly with PUTs. Test exercises the
      # mismatch path: GET reports 0 (snapshots disabled), enabler
      # PUTs the configured retention, and the adapter returns the
      # post-update state shape.
      {:ok, agent} = Agent.start_link(fn -> [] end)

      stub_fly(fn conn ->
        case {conn.method, conn.request_path} do
          {"GET", "/v1/apps/gbrain-app-42/volumes/vol_xyz"} ->
            Agent.update(agent, &[:get | &1])
            send_json(conn, 200, %{"id" => "vol_xyz", "snapshot_retention" => 0})

          {"PUT", "/v1/apps/gbrain-app-42/volumes/vol_xyz"} ->
            {:ok, body, conn} = Plug.Conn.read_body(conn)
            decoded = Jason.decode!(body)
            assert decoded["snapshot_retention"] == 7
            Agent.update(agent, &[:put | &1])
            send_json(conn, 200, %{"id" => "vol_xyz", "snapshot_retention" => 7})
        end
      end)

      assert {:ok, %{id: "vol_xyz", retention_days: 7}} =
               Fly.update_volume("vol_xyz",
                 app_name: "gbrain-app-42",
                 snapshot_retention: 7
               )

      assert Agent.get(agent, & &1) == [:put, :get]
    end

    test "skips the PUT when the current retention already matches (idempotent)" do
      # Operator re-runs the enabler every cycle. Without the GET
      # short-circuit, every re-run would be N PUTs against Fly for
      # no behavior change. Test pins the no-PUT path.
      {:ok, agent} = Agent.start_link(fn -> [] end)

      stub_fly(fn conn ->
        case {conn.method, conn.request_path} do
          {"GET", "/v1/apps/gbrain-app-42/volumes/vol_xyz"} ->
            Agent.update(agent, &[:get | &1])
            send_json(conn, 200, %{"id" => "vol_xyz", "snapshot_retention" => 7})

          {"PUT", _} ->
            flunk("expected no PUT — current retention already matches")
        end
      end)

      assert {:ok, %{id: "vol_xyz", retention_days: 7}} =
               Fly.update_volume("vol_xyz",
                 app_name: "gbrain-app-42",
                 snapshot_retention: 7
               )

      assert Agent.get(agent, & &1) == [:get]
    end

    test "PUT 5xx surfaces an {:error, _}" do
      stub_fly(fn conn ->
        case {conn.method, conn.request_path} do
          {"GET", "/v1/apps/gbrain-app-42/volumes/vol_xyz"} ->
            send_json(conn, 200, %{"id" => "vol_xyz", "snapshot_retention" => 0})

          {"PUT", "/v1/apps/gbrain-app-42/volumes/vol_xyz"} ->
            send_json(conn, 503, %{"error" => "down"})
        end
      end)

      assert {:error, _} =
               Fly.update_volume("vol_xyz",
                 app_name: "gbrain-app-42",
                 snapshot_retention: 7
               )
    end

    test "GET 404 surfaces — operator can decide whether the row is stale" do
      stub_fly(fn conn -> send_json(conn, 404, %{}) end)

      assert {:error, %{status: 404}} =
               Fly.update_volume("vol_gone",
                 app_name: "gbrain-app-42",
                 snapshot_retention: 7
               )
    end

    test "PUT response without echoed retention is still accepted" do
      # Defense against Fly omitting the field in the 200 body. We've
      # already done the GET to detect the mismatch, the PUT returned
      # success — assume the value we asked for landed.
      stub_fly(fn conn ->
        case {conn.method, conn.request_path} do
          {"GET", "/v1/apps/gbrain-app-42/volumes/vol_xyz"} ->
            send_json(conn, 200, %{"id" => "vol_xyz", "snapshot_retention" => 0})

          {"PUT", "/v1/apps/gbrain-app-42/volumes/vol_xyz"} ->
            send_json(conn, 200, %{"id" => "vol_xyz"})
        end
      end)

      assert {:ok, %{id: "vol_xyz", retention_days: 7}} =
               Fly.update_volume("vol_xyz",
                 app_name: "gbrain-app-42",
                 snapshot_retention: 7
               )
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

    test "accepts a bare list response from /v1/apps (no `apps` envelope)" do
      # Some Fly API revisions return the apps array as the top-level
      # body rather than wrapped in `%{"apps" => [...]}`. The adapter
      # accepts both shapes so we don't break on a Fly response change.
      stub_fly(fn conn ->
        send_json(conn, 200, [%{"name" => "gbrain-app-1"}, %{"name" => "gbrain-app-2"}])
      end)

      assert {:ok, [%{"name" => "gbrain-app-1"}, %{"name" => "gbrain-app-2"}]} =
               Fly.list_org_apps()
    end

    test "unexpected response shape returns {:error, {:unexpected_apps_shape, body}}" do
      # Defense against Fly silently changing the response schema —
      # surface clearly rather than crashing deeper in the classifier.
      stub_fly(fn conn -> send_json(conn, 200, %{"unexpected" => "shape"}) end)

      assert {:error, {:unexpected_apps_shape, %{"unexpected" => "shape"}}} =
               Fly.list_org_apps()
    end
  end

  # ── audit_drift ─────────────────────────────────────────────────

  describe "audit_drift/1" do
    test "empty org returns :not_applicable (no fleet to compare)" do
      stub_fly(fn conn ->
        assert conn.request_path == "/v1/apps"
        send_json(conn, 200, %{"apps" => []})
      end)

      assert {:ok, :not_applicable} = Fly.audit_drift([1, 2, 3])
    end

    test "buckets a populated org against the known machine ids" do
      stub_fly(fn conn ->
        send_json(conn, 200, %{
          "apps" => [
            %{"name" => "gbrain-app-1"},
            %{"name" => "gbrain-app-99"},
            %{"name" => "gbrain-staging"},
            # name missing entirely — should be filtered out by the
            # `is_binary(name)` comprehension guard
            %{"foo" => "bar"}
          ]
        })
      end)

      assert {:ok, %{orphans: ["gbrain-app-99"], missing: missing, unknown: unknown}} =
               Fly.audit_drift([1])

      assert missing == []
      assert "gbrain-staging" in unknown
    end

    test "transport errors propagate from list_org_apps" do
      stub_fly(fn conn -> send_json(conn, 503, %{}) end)
      assert {:error, _} = Fly.audit_drift([1])
    end
  end

  # ── destroy_app — non-404 error path ────────────────────────────

  describe "destroy_app/1 — error surface" do
    test "5xx surfaces {:error, _} (non-404 error path)" do
      stub_fly(fn conn -> send_json(conn, 500, %{"error" => "boom"}) end)

      assert {:error, _} = Fly.destroy_app(app_name: "gbrain-app-42")
    end
  end

  # ── simple_action_post — 404 → :missing branch ──────────────────

  describe "lifecycle 404s" do
    test "start_machine 404 → {:error, :missing} (not the generic error)" do
      # The lifecycle verbs distinguish 404 (the machine is gone) from
      # any other error so the caller can decide whether to mark the
      # row missing vs. retry the action.
      stub_fly(fn conn -> send_json(conn, 404, %{}) end)
      assert {:error, :missing} = Fly.start_machine("m1", app_name: "gbrain-app-42")
    end

    test "stop_machine 404 → {:error, :missing}" do
      stub_fly(fn conn -> send_json(conn, 404, %{}) end)
      assert {:error, :missing} = Fly.stop_machine("m1", app_name: "gbrain-app-42")
    end

    test "restart_machine 404 → {:error, :missing}" do
      stub_fly(fn conn -> send_json(conn, 404, %{}) end)
      assert {:error, :missing} = Fly.restart_machine("m1", app_name: "gbrain-app-42")
    end
  end

  # ── get_status — "starting" → :started ──────────────────────────

  describe "get_status/2 — starting state" do
    test "Fly's `starting` state maps to :started" do
      # A machine that's in the process of booting is reported as
      # `started` to the lifecycle layer — we don't want a transient
      # status flicker to surface as `failed` to operators.
      stub_fly(fn conn -> send_json(conn, 200, %{"state" => "starting"}) end)
      assert {:ok, :started} = Fly.get_status("m1", app_name: "gbrain-app-42")
    end
  end

  # ── exec/3 ──────────────────────────────────────────────────────

  describe "exec/3" do
    test "exit_code 0 joins stdout + stderr into a single :ok blob" do
      stub_fly(fn conn ->
        assert conn.method == "POST"
        assert conn.request_path == "/v1/apps/gbrain-app-42/machines/m1/exec"

        {:ok, body, conn} = Plug.Conn.read_body(conn)
        decoded = Jason.decode!(body)

        # exec commands are wrapped in `runuser -u gbrain -- env HOME=/data ...`
        # — the platform must always see the wrapped form, never the
        # raw argv.
        assert ["runuser", "-u", "gbrain", "--", "env", "HOME=/data" | _] =
                 decoded["command"]

        send_json(conn, 200, %{
          "stdout" => "hello\n",
          "stderr" => "",
          "exit_code" => 0
        })
      end)

      assert {:ok, "hello\n"} =
               Fly.exec("m1", ["echo", "hello"], app_name: "gbrain-app-42")
    end

    test "non-zero exit_code returns {:error, \"exit N: …\"}" do
      stub_fly(fn conn ->
        send_json(conn, 200, %{
          "stdout" => "",
          "stderr" => "permission denied",
          "exit_code" => 1
        })
      end)

      assert {:error, "exit 1: permission denied"} =
               Fly.exec("m1", ["cat", "/secret"], app_name: "gbrain-app-42")
    end

    test "non-zero exit with empty stderr falls back to stdout in the message" do
      stub_fly(fn conn ->
        send_json(conn, 200, %{
          "stdout" => "boom",
          "stderr" => nil,
          "exit_code" => 137
        })
      end)

      assert {:error, "exit 137: boom"} =
               Fly.exec("m1", ["false"], app_name: "gbrain-app-42")
    end

    test "an unrecognized response shape surfaces an :error tuple, not a crash" do
      stub_fly(fn conn -> send_json(conn, 200, %{"unexpected" => "shape"}) end)

      assert {:error, msg} = Fly.exec("m1", ["echo"], app_name: "gbrain-app-42")
      assert msg =~ "unexpected exec response"
    end

    test "5xx surfaces a plain {:error, _}" do
      stub_fly(fn conn -> send_json(conn, 502, %{}) end)
      assert {:error, _} = Fly.exec("m1", ["echo"], app_name: "gbrain-app-42")
    end

    test "transport-level failures (Req.Test.transport_error) surface as {:error, reason}" do
      # Distinct from a 5xx — this is the "DNS failed / connection
      # refused / TLS broke" path where Req itself returns
      # {:error, _} rather than {:ok, %{status: ...}}. The adapter's
      # `handle({:error, reason})` clause forwards the reason verbatim.
      stub_fly(fn conn -> Req.Test.transport_error(conn, :timeout) end)

      assert {:error, %Req.TransportError{reason: :timeout}} =
               Fly.exec("m1", ["echo"], app_name: "gbrain-app-42")
    end
  end

  # ── find_machine_for_volume/2 ───────────────────────────────────

  describe "find_machine_for_volume/2" do
    test "returns {:ok, machine_id} from attached_machine_id field" do
      stub_fly(fn conn ->
        assert conn.method == "GET"
        assert conn.request_path == "/v1/apps/gbrain-app-42/volumes/vol_xyz"
        send_json(conn, 200, %{"attached_machine_id" => "m1"})
      end)

      assert {:ok, "m1"} =
               Fly.find_machine_for_volume("vol_xyz", app_name: "gbrain-app-42")
    end

    test "returns {:ok, machine_id} from legacy attached_machine field" do
      # Fly has historically used both `attached_machine` and
      # `attached_machine_id`. We accept both to ride out any platform
      # rename without breaking the recovery path.
      stub_fly(fn conn -> send_json(conn, 200, %{"attached_machine" => "m2"}) end)

      assert {:ok, "m2"} =
               Fly.find_machine_for_volume("vol_xyz", app_name: "gbrain-app-42")
    end

    test "an empty string machine_id is treated as orphan, not as a real attachment" do
      stub_fly(fn conn -> send_json(conn, 200, %{"attached_machine_id" => ""}) end)

      assert {:ok, :orphan} =
               Fly.find_machine_for_volume("vol_xyz", app_name: "gbrain-app-42")
    end

    test "no attached fields at all → {:ok, :orphan}" do
      stub_fly(fn conn -> send_json(conn, 200, %{"id" => "vol_xyz"}) end)

      assert {:ok, :orphan} =
               Fly.find_machine_for_volume("vol_xyz", app_name: "gbrain-app-42")
    end

    test "404 on the volume → {:error, :volume_gone}" do
      stub_fly(fn conn -> send_json(conn, 404, %{}) end)

      assert {:error, :volume_gone} =
               Fly.find_machine_for_volume("vol_gone", app_name: "gbrain-app-42")
    end

    test "5xx surfaces a generic {:error, _}" do
      stub_fly(fn conn -> send_json(conn, 503, %{}) end)
      assert {:error, _} = Fly.find_machine_for_volume("vol", app_name: "gbrain-app-42")
    end
  end

  # ── create_volume / create_machine — ensure_app chain ───────────
  #
  # These tests drive the per-tenant app bootstrap through `create_volume`
  # and `create_machine`. The chain is:
  #
  #   1. POST  /v1/apps                       (create the app — or 422 if it exists)
  #   2. GET   /v1/apps/<name>                (verify org + network match)
  #   3. GraphQL allocateIpAddress            (allocate the Flycast IP)
  #   4. GraphQL ListAppIps                   (audit that nothing public snuck in)
  #   5. POST  /v1/apps/<name>/volumes        (the actual create_volume call)
  #      -or-  POST /v1/apps/<name>/machines  (the actual create_machine call)
  #
  # Steps 3 + 4 hit `api.fly.io/graphql`, not `api.machines.dev`, so a
  # single Req.Test plug stub naturally dispatches on `conn.host`.

  describe "create_volume/2 — full ensure_app chain" do
    setup do
      # ensure_app memoizes :ok per-process in the process dictionary —
      # clear it so each test in this describe block re-runs the chain
      # from a clean slate.
      Process.delete({Fly, :ensure_app, "gbrain-app-77"})
      :ok
    end

    test "happy path: POSTs the volume body and returns {:ok, %{id: …}}" do
      stub_fly(fn conn ->
        case {conn.host, conn.method, conn.request_path} do
          {"api.machines.dev", "POST", "/v1/apps"} ->
            send_json(conn, 200, %{"name" => "gbrain-app-77"})

          {"api.machines.dev", "GET", "/v1/apps/gbrain-app-77"} ->
            send_json(conn, 200, %{
              "name" => "gbrain-app-77",
              "organization" => %{"slug" => "gbrain"},
              "network" => "gbrain-app-77"
            })

          {"api.fly.io", "POST", "/graphql"} ->
            graphql_response(conn)

          {"api.machines.dev", "POST", "/v1/apps/gbrain-app-77/volumes"} ->
            {:ok, body, conn} = Plug.Conn.read_body(conn)
            decoded = Jason.decode!(body)
            # volume_name/1 underscores dashes
            assert decoded["name"] == "gbrain_brain_77"
            assert decoded["size_gb"] == 10
            # Daily snapshots are our recovery floor — every new
            # volume is created with a positive `snapshot_retention`
            # so we always have at least 24h of history available.
            # Test #252: the value comes from
            # `Fly.default_snapshot_retention_days/0` unless an
            # explicit opt overrides it.
            assert decoded["snapshot_retention"] ==
                     Fly.default_snapshot_retention_days()

            send_json(conn, 200, %{"id" => "vol_new"})
        end
      end)

      assert {:ok, %{id: "vol_new"}} =
               Fly.create_volume("brain-77",
                 app_name: "gbrain-app-77",
                 size_gb: 10,
                 region: "ord"
               )
    end

    test "snapshot_retention opt overrides the adapter default" do
      # Operator-driven retention override (e.g. a customer with a
      # custom SLA) flows through `opts[:snapshot_retention]` and
      # lands in the body verbatim. Pin the contract so a future
      # rename in the adapter doesn't silently strand callers.
      stub_fly(fn conn ->
        case {conn.host, conn.method, conn.request_path} do
          {"api.machines.dev", "POST", "/v1/apps"} ->
            send_json(conn, 200, %{"name" => "gbrain-app-77"})

          {"api.machines.dev", "GET", "/v1/apps/gbrain-app-77"} ->
            send_json(conn, 200, %{
              "name" => "gbrain-app-77",
              "organization" => %{"slug" => "gbrain"},
              "network" => "gbrain-app-77"
            })

          {"api.fly.io", "POST", "/graphql"} ->
            graphql_response(conn)

          {"api.machines.dev", "POST", "/v1/apps/gbrain-app-77/volumes"} ->
            {:ok, body, conn} = Plug.Conn.read_body(conn)
            decoded = Jason.decode!(body)
            assert decoded["snapshot_retention"] == 30
            send_json(conn, 200, %{"id" => "vol_custom"})
        end
      end)

      assert {:ok, %{id: "vol_custom"}} =
               Fly.create_volume("brain-77",
                 app_name: "gbrain-app-77",
                 size_gb: 10,
                 snapshot_retention: 30
               )
    end

    test "ensure_app is memoized per-process — second call doesn't re-bootstrap" do
      # The chain runs once; on the second create_volume call the
      # adapter should skip straight to the volume POST. We assert by
      # counting calls per-route.
      {:ok, calls} = Agent.start_link(fn -> %{} end)

      stub_fly(fn conn ->
        key = {conn.host, conn.method, conn.request_path}
        Agent.update(calls, fn m -> Map.update(m, key, 1, &(&1 + 1)) end)

        case key do
          {"api.machines.dev", "POST", "/v1/apps"} ->
            send_json(conn, 200, %{"name" => "gbrain-app-77"})

          {"api.machines.dev", "GET", "/v1/apps/gbrain-app-77"} ->
            send_json(conn, 200, %{
              "name" => "gbrain-app-77",
              "organization" => %{"slug" => "gbrain"},
              "network" => "gbrain-app-77"
            })

          {"api.fly.io", "POST", "/graphql"} ->
            graphql_response(conn)

          {"api.machines.dev", "POST", "/v1/apps/gbrain-app-77/volumes"} ->
            send_json(conn, 200, %{"id" => "vol_new"})
        end
      end)

      assert {:ok, _} =
               Fly.create_volume("brain-77",
                 app_name: "gbrain-app-77",
                 size_gb: 10
               )

      assert {:ok, _} =
               Fly.create_volume("brain-77-other",
                 app_name: "gbrain-app-77",
                 size_gb: 10
               )

      counts = Agent.get(calls, & &1)
      assert counts[{"api.machines.dev", "POST", "/v1/apps"}] == 1
      assert counts[{"api.machines.dev", "GET", "/v1/apps/gbrain-app-77"}] == 1
      assert counts[{"api.machines.dev", "POST", "/v1/apps/gbrain-app-77/volumes"}] == 2
    end

    test "422 on /apps is benign (idempotent re-create); flow continues" do
      stub_fly(fn conn ->
        case {conn.host, conn.method, conn.request_path} do
          {"api.machines.dev", "POST", "/v1/apps"} ->
            # Fly's "name has already been taken" — we treat it as ok.
            send_json(conn, 422, %{"error" => "name has already been taken"})

          {"api.machines.dev", "GET", "/v1/apps/gbrain-app-77"} ->
            send_json(conn, 200, %{
              "name" => "gbrain-app-77",
              "organization" => %{"slug" => "gbrain"},
              "network" => "gbrain-app-77"
            })

          {"api.fly.io", "POST", "/graphql"} ->
            graphql_response(conn)

          {"api.machines.dev", "POST", "/v1/apps/gbrain-app-77/volumes"} ->
            send_json(conn, 200, %{"id" => "vol_existing"})
        end
      end)

      assert {:ok, %{id: "vol_existing"}} =
               Fly.create_volume("brain-77",
                 app_name: "gbrain-app-77",
                 size_gb: 10
               )
    end

    test "missing :size_gb raises a useful error" do
      assert_raise RuntimeError, ~r/:size_gb opt is required/, fn ->
        Fly.create_volume("brain-77", app_name: "gbrain-app-77")
      end
    end

    test "non-422 error on POST /apps fails the whole chain" do
      stub_fly(fn conn ->
        case {conn.host, conn.method, conn.request_path} do
          {"api.machines.dev", "POST", "/v1/apps"} ->
            send_json(conn, 500, %{"error" => "internal"})
        end
      end)

      assert {:error, _} =
               Fly.create_volume("brain-77",
                 app_name: "gbrain-app-77",
                 size_gb: 10
               )
    end

    test "wrong org in the audit aborts before volume create" do
      # Defense in depth: even if the create call somehow succeeded,
      # the audit GET catches the wrong org and stops the chain.
      stub_fly(fn conn ->
        case {conn.host, conn.method, conn.request_path} do
          {"api.machines.dev", "POST", "/v1/apps"} ->
            send_json(conn, 200, %{"name" => "gbrain-app-77"})

          {"api.machines.dev", "GET", "/v1/apps/gbrain-app-77"} ->
            send_json(conn, 200, %{
              "name" => "gbrain-app-77",
              "organization" => %{"slug" => "some-other-org"},
              "network" => "gbrain-app-77"
            })
        end
      end)

      assert {:error, {:wrong_org, %{actual: "some-other-org", expected: "gbrain"}}} =
               Fly.create_volume("brain-77",
                 app_name: "gbrain-app-77",
                 size_gb: 10
               )
    end

    test "wrong network in the audit aborts before volume create" do
      stub_fly(fn conn ->
        case {conn.host, conn.method, conn.request_path} do
          {"api.machines.dev", "POST", "/v1/apps"} ->
            send_json(conn, 200, %{"name" => "gbrain-app-77"})

          {"api.machines.dev", "GET", "/v1/apps/gbrain-app-77"} ->
            send_json(conn, 200, %{
              "name" => "gbrain-app-77",
              "organization_slug" => "gbrain",
              "network" => "shared-net"
            })
        end
      end)

      assert {:error, {:wrong_network, %{actual: "shared-net"}}} =
               Fly.create_volume("brain-77",
                 app_name: "gbrain-app-77",
                 size_gb: 10
               )
    end

    test "5xx on the audit GET surfaces as {:app_audit_failed, …}" do
      stub_fly(fn conn ->
        case {conn.host, conn.method, conn.request_path} do
          {"api.machines.dev", "POST", "/v1/apps"} ->
            send_json(conn, 200, %{"name" => "gbrain-app-77"})

          {"api.machines.dev", "GET", "/v1/apps/gbrain-app-77"} ->
            send_json(conn, 503, %{"error" => "down"})
        end
      end)

      assert {:error, {:app_audit_failed, %{app: "gbrain-app-77"}}} =
               Fly.create_volume("brain-77",
                 app_name: "gbrain-app-77",
                 size_gb: 10
               )
    end
  end

  describe "create_machine/2 — happy path" do
    setup do
      Process.delete({Fly, :ensure_app, "gbrain-app-77"})
      :ok
    end

    test "returns {:ok, %{id, endpoint}} pointing at <app>.flycast:18789" do
      stub_fly(fn conn ->
        case {conn.host, conn.method, conn.request_path} do
          {"api.machines.dev", "POST", "/v1/apps"} ->
            send_json(conn, 200, %{"name" => "gbrain-app-77"})

          {"api.machines.dev", "GET", "/v1/apps/gbrain-app-77"} ->
            send_json(conn, 200, %{
              "name" => "gbrain-app-77",
              "organization" => %{"slug" => "gbrain"},
              "network" => "gbrain-app-77"
            })

          {"api.fly.io", "POST", "/graphql"} ->
            graphql_response(conn)

          {"api.machines.dev", "POST", "/v1/apps/gbrain-app-77/machines"} ->
            send_json(conn, 200, %{"id" => "mach_new"})
        end
      end)

      assert {:ok, %{id: "mach_new", endpoint: %{host: host, port: 18_789}}} =
               Fly.create_machine("gbrain-machine-77",
                 app_name: "gbrain-app-77",
                 image: "registry.fly.io/runtime:latest",
                 size: "shared-cpu-1x",
                 memory_mb: 1024
               )

      assert host == "gbrain-app-77.flycast"
    end

    test "captures the resolved digest from Fly's response as :image_ref" do
      # This is the load-bearing change for #258 — pre-fix the row got
      # stamped with the tag string we asked Fly to pull (`:latest`),
      # so two brains created at different times under the same tag
      # were indistinguishable in the DB. Now we stamp the
      # content-addressed form (`<image>@<digest>`) the platform
      # actually resolved.
      stub_fly(fn conn ->
        case {conn.host, conn.method, conn.request_path} do
          {"api.machines.dev", "POST", "/v1/apps"} ->
            send_json(conn, 200, %{"name" => "gbrain-app-77"})

          {"api.machines.dev", "GET", "/v1/apps/gbrain-app-77"} ->
            send_json(conn, 200, %{
              "name" => "gbrain-app-77",
              "organization" => %{"slug" => "gbrain"},
              "network" => "gbrain-app-77"
            })

          {"api.fly.io", "POST", "/graphql"} ->
            graphql_response(conn)

          {"api.machines.dev", "POST", "/v1/apps/gbrain-app-77/machines"} ->
            send_json(conn, 200, %{
              "id" => "mach_new",
              "config" => %{"image" => "registry.fly.io/runtime:latest"},
              "image_ref" => %{
                "registry" => "registry.fly.io",
                "repository" => "runtime",
                "tag" => "latest",
                "digest" => "sha256:c7ceecc7"
              }
            })
        end
      end)

      assert {:ok, %{image_ref: "registry.fly.io/runtime:latest@sha256:c7ceecc7"}} =
               Fly.create_machine("gbrain-machine-77",
                 app_name: "gbrain-app-77",
                 image: "registry.fly.io/runtime:latest",
                 size: "shared-cpu-1x",
                 memory_mb: 1024
               )
    end

    test "create-response with no digest yet → :image_ref falls back to the requested string" do
      # Defensive — Fly resolves digests at machine-create time but
      # the API has historically been observed returning the create
      # response before the puller finishes on busy regions. We accept
      # the requested image string as a fallback; the next
      # inspect_machine call (via the backfill task) refreshes to the
      # content-addressed form.
      stub_fly(fn conn ->
        case {conn.host, conn.method, conn.request_path} do
          {"api.machines.dev", "POST", "/v1/apps"} ->
            send_json(conn, 200, %{"name" => "gbrain-app-77"})

          {"api.machines.dev", "GET", "/v1/apps/gbrain-app-77"} ->
            send_json(conn, 200, %{
              "name" => "gbrain-app-77",
              "organization" => %{"slug" => "gbrain"},
              "network" => "gbrain-app-77"
            })

          {"api.fly.io", "POST", "/graphql"} ->
            graphql_response(conn)

          {"api.machines.dev", "POST", "/v1/apps/gbrain-app-77/machines"} ->
            send_json(conn, 200, %{
              "id" => "mach_new",
              "config" => %{"image" => "registry.fly.io/runtime:latest"}
              # no `image_ref` key at all
            })
        end
      end)

      assert {:ok, %{image_ref: "registry.fly.io/runtime:latest"}} =
               Fly.create_machine("gbrain-machine-77",
                 app_name: "gbrain-app-77",
                 image: "registry.fly.io/runtime:latest",
                 size: "shared-cpu-1x",
                 memory_mb: 1024
               )
    end
  end

  # ── ensure_app — IP audit safety ────────────────────────────────

  describe "ensure_app/1 — IP audit failure modes" do
    setup do
      Process.delete({Fly, :ensure_app, "gbrain-app-77"})
      :ok
    end

    test "a public IP allocation aborts ensure_app with :public_ips_present" do
      # If the IP audit comes back with anything that isn't private_v6
      # or private_v4, we refuse to continue. This is a critical
      # invariant: tenant machines must never be publicly addressable.
      stub_fly(fn conn ->
        case {conn.host, conn.method, conn.request_path} do
          {"api.machines.dev", "POST", "/v1/apps"} ->
            send_json(conn, 200, %{"name" => "gbrain-app-77"})

          {"api.machines.dev", "GET", "/v1/apps/gbrain-app-77"} ->
            send_json(conn, 200, %{
              "name" => "gbrain-app-77",
              "organization" => %{"slug" => "gbrain"},
              "network" => "gbrain-app-77"
            })

          {"api.fly.io", "POST", "/graphql"} ->
            {:ok, body, conn} = Plug.Conn.read_body(conn)
            decoded = Jason.decode!(body)

            cond do
              decoded["query"] =~ "mutation AllocateIpAddress" ->
                send_json(conn, 200, %{
                  "data" => %{
                    "allocateIpAddress" => %{
                      "ipAddress" => %{
                        "address" => "fdaa::1",
                        "type" => "private_v6"
                      }
                    }
                  }
                })

              decoded["query"] =~ "query ListAppIps" ->
                send_json(conn, 200, %{
                  "data" => %{
                    "app" => %{
                      "ipAddresses" => %{
                        "nodes" => [
                          %{"type" => "private_v6", "address" => "fdaa::1"},
                          # The public IP that should trip the audit:
                          %{"type" => "v4", "address" => "37.16.0.1"}
                        ]
                      }
                    }
                  }
                })
            end
        end
      end)

      assert {:error, {:public_ips_present, %{app: "gbrain-app-77", types: ["v4"]}}} =
               Fly.create_volume("brain-77",
                 app_name: "gbrain-app-77",
                 size_gb: 10
               )
    end

    test "GraphQL transport error during IP audit surfaces :ip_audit_failed" do
      stub_fly(fn conn ->
        case {conn.host, conn.method, conn.request_path} do
          {"api.machines.dev", "POST", "/v1/apps"} ->
            send_json(conn, 200, %{"name" => "gbrain-app-77"})

          {"api.machines.dev", "GET", "/v1/apps/gbrain-app-77"} ->
            send_json(conn, 200, %{
              "name" => "gbrain-app-77",
              "organization" => %{"slug" => "gbrain"},
              "network" => "gbrain-app-77"
            })

          {"api.fly.io", "POST", "/graphql"} ->
            {:ok, body, conn} = Plug.Conn.read_body(conn)
            decoded = Jason.decode!(body)

            cond do
              decoded["query"] =~ "mutation AllocateIpAddress" ->
                send_json(conn, 200, %{
                  "data" => %{
                    "allocateIpAddress" => %{
                      "ipAddress" => %{"address" => "fdaa::1", "type" => "private_v6"}
                    }
                  }
                })

              decoded["query"] =~ "query ListAppIps" ->
                # GraphQL-level error during the audit list call.
                send_json(conn, 200, %{"errors" => [%{"message" => "boom"}]})
            end
        end
      end)

      assert {:error, {:ip_audit_failed, %{app: "gbrain-app-77"}}} =
               Fly.create_volume("brain-77",
                 app_name: "gbrain-app-77",
                 size_gb: 10
               )
    end

    test "GraphQL error during allocate_flycast_ip surfaces verbatim" do
      stub_fly(fn conn ->
        case {conn.host, conn.method, conn.request_path} do
          {"api.machines.dev", "POST", "/v1/apps"} ->
            send_json(conn, 200, %{"name" => "gbrain-app-77"})

          {"api.machines.dev", "GET", "/v1/apps/gbrain-app-77"} ->
            send_json(conn, 200, %{
              "name" => "gbrain-app-77",
              "organization" => %{"slug" => "gbrain"},
              "network" => "gbrain-app-77"
            })

          {"api.fly.io", "POST", "/graphql"} ->
            send_json(conn, 200, %{"errors" => [%{"message" => "unauthorized"}]})
        end
      end)

      assert {:error, {:graphql_errors, _}} =
               Fly.create_volume("brain-77",
                 app_name: "gbrain-app-77",
                 size_gb: 10
               )
    end
  end

  # ── helpers ─────────────────────────────────────────────────────

  defp graphql_response(conn) do
    # Default GraphQL stub that satisfies both calls the ensure_app
    # chain makes (allocateIpAddress + ListAppIps) with a clean
    # private_v6-only result.
    {:ok, body, conn} = Plug.Conn.read_body(conn)
    decoded = Jason.decode!(body)

    cond do
      decoded["query"] =~ "mutation AllocateIpAddress" ->
        send_json(conn, 200, %{
          "data" => %{
            "allocateIpAddress" => %{
              "ipAddress" => %{
                "address" => "fdaa::1",
                "type" => "private_v6"
              }
            }
          }
        })

      decoded["query"] =~ "query ListAppIps" ->
        send_json(conn, 200, %{
          "data" => %{
            "app" => %{
              "ipAddresses" => %{
                "nodes" => [%{"type" => "private_v6", "address" => "fdaa::1"}]
              }
            }
          }
        })
    end
  end
end
