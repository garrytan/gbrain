defmodule GBrain.Harnesses.OpenClaw.PairingTest do
  use GBrain.DataCase, async: true

  alias GBrain.Harnesses.OpenClaw.Pairing
  alias GBrain.Harnesses.OpenClaw.Credential
  alias GBrain.{Harnesses, Machines}
  alias GBrain.Machines.Machine

  import GBrain.TestHelpers

  setup do
    {:ok, agent} = GBrain.Infra.Adapters.Stub.start_link()
    harness = harness_fixture(org_fixture())

    GBrain.Infra.Adapters.Stub.with_agent(agent, fn ->
      {:ok, _} = Harnesses.provision(harness)
    end)

    harness = GBrain.Repo.reload!(harness)
    machine = Harnesses.current_machine(harness)
    cred = GBrain.Repo.get_by(Credential, harness_id: harness.id)
    {:ok, harness: harness, machine: machine, cred: cred, agent: agent}
  end

  describe "ensure_paired/2" do
    test "returns :ok immediately when ws_caller succeeds first try (already paired)",
         %{harness: harness} do
      ws_caller =
        record_calls(fn _url, _token ->
          {:ok, %{"ok" => true}}
        end)

      assert :ok =
               Pairing.ensure_paired(harness,
                 ws_caller: ws_caller,
                 approver: fn _, _, _, _ -> raise "should not approve" end,
                 sleep: fn _ -> :ok end,
                 readiness: fn _, _ -> :ok end
               )

      assert length(recorded_calls(ws_caller)) == 1
    end

    test "approves the pending pairing then retries on NOT_PAIRED", %{harness: harness} do
      ws_results =
        :counters.new(1, [:atomics])

      ws_caller = fn _url, _token ->
        case :counters.add(ws_results, 1, 1) do
          _ ->
            n = :counters.get(ws_results, 1)

            if n == 1 do
              {:error,
               {:rpc_error,
                %{
                  "code" => "NOT_PAIRED",
                  "details" => %{"requestId" => "req-abc"},
                  "message" => "pairing required"
                }}}
            else
              {:ok, %{"ok" => true}}
            end
        end
      end

      approver = record_calls(fn _brain, _machine, _token, _req_id -> :ok end)

      assert :ok =
               Pairing.ensure_paired(harness,
                 ws_caller: ws_caller,
                 approver: approver,
                 sleep: fn _ -> :ok end,
                 readiness: fn _, _ -> :ok end
               )

      assert [{[_brain, _machine, _token, "req-abc"], :ok}] = recorded_calls(approver)
    end

    test "returns {:error, :pairing_timeout} when deadline passes without success",
         %{harness: harness} do
      ws_caller = fn _url, _token -> {:error, :econnrefused} end

      # `readiness :ok` clears the gateway-readiness gate so we land
      # in the pairing loop; `timeout_ms: 100` is the loop's overall
      # deadline. The first `ws_caller` returns immediately and sleep
      # is stubbed, so the loop blows through its budget on the first
      # iteration. 100ms (vs. 5ms previously) leaves room for the
      # `Harnesses.get_health/1` SELECT inside `health_fresh?` —
      # that's why this matches `:pairing_timeout` and not the
      # gateway-readiness check.
      assert {:error, :pairing_timeout} =
               Pairing.ensure_paired(harness,
                 ws_caller: ws_caller,
                 approver: fn _, _, _, _ -> raise "should not approve" end,
                 sleep: fn _ -> :ok end,
                 readiness: fn _, _ -> :ok end,
                 timeout_ms: 100
               )
    end

    test "returns {:error, :gateway_readiness_timeout} if gateway never reports ready",
         %{harness: harness} do
      assert {:error, :gateway_readiness_timeout} =
               Pairing.ensure_paired(harness,
                 ws_caller: fn _, _ -> raise "should not call ws" end,
                 approver: fn _, _, _, _ -> raise "should not approve" end,
                 sleep: fn _ -> :ok end,
                 readiness: fn _, _ -> :not_ready end,
                 timeout_ms: 5
               )
    end

    test "surfaces approve failure as {:error, {:approve_failed, _}}",
         %{harness: harness} do
      ws_caller = fn _url, _token ->
        {:error,
         {:rpc_error,
          %{"code" => "NOT_PAIRED", "details" => %{"requestId" => "req-xyz"}, "message" => "x"}}}
      end

      approver = fn _brain, _machine, _token, _req_id -> {:error, :exec_failed} end

      assert {:error, {:approve_failed, :exec_failed}} =
               Pairing.ensure_paired(harness,
                 ws_caller: ws_caller,
                 approver: approver,
                 sleep: fn _ -> :ok end,
                 readiness: fn _, _ -> :ok end
               )
    end

    test "stops retrying on a non-NOT_PAIRED rpc_error (won't resolve by sleeping)",
         %{harness: harness} do
      err = {:rpc_error, %{"code" => "AUTH_TOKEN_MISMATCH", "message" => "bad token"}}
      ws_caller = fn _url, _token -> {:error, err} end

      assert {:error, ^err} =
               Pairing.ensure_paired(harness,
                 ws_caller: ws_caller,
                 approver: fn _, _, _, _ -> raise "should not approve" end,
                 sleep: fn _ -> :ok end,
                 readiness: fn _, _ -> :ok end
               )
    end

    test "returns {:error, :no_machine} when brain has no machine row" do
      harness = harness_fixture(org_fixture())
      assert {:error, :no_machine} = Pairing.ensure_paired(harness)
    end

    test "returns {:error, :no_endpoint_url} when machine wasn't given an endpoint",
         %{harness: harness, machine: machine} do
      {:ok, _} =
        machine
        |> Machine.endpoint_url_changeset(nil)
        |> GBrain.Repo.update()

      assert {:error, :no_endpoint_url} = Pairing.ensure_paired(harness)
    end

    test "skips the readiness exec probe when harness_health is fresh + :healthy",
         %{harness: harness, machine: machine} do
      # Latest probe :healthy within 60s — the brain is provably alive,
      # we don't need to spend ~3.5s on a Fly Machines exec to
      # double-check.
      {:ok, _} =
        Machines.upsert_health(machine, %{
          status: :healthy,
          last_probed_at: DateTime.utc_now(),
          layer: :app
        })

      readiness = fn _, _ -> raise "readiness probe must not run when health is fresh" end

      assert :ok =
               Pairing.ensure_paired(harness,
                 ws_caller: fn _url, _token -> {:ok, %{"ok" => true}} end,
                 approver: fn _, _, _, _ -> raise "should not approve" end,
                 sleep: fn _ -> :ok end,
                 readiness: readiness
               )
    end

    test "still runs the readiness probe when no health row exists yet",
         %{harness: harness} do
      # Brand-new or long-silent brain: no harness_health row. The
      # fast path must NOT trigger; we fall back to the exec probe.
      probe_ran = :counters.new(1, [:atomics])

      readiness = fn _, _ ->
        :counters.add(probe_ran, 1, 1)
        :ok
      end

      assert :ok =
               Pairing.ensure_paired(harness,
                 ws_caller: fn _url, _token -> {:ok, %{"ok" => true}} end,
                 approver: fn _, _, _, _ -> raise "should not approve" end,
                 sleep: fn _ -> :ok end,
                 readiness: readiness
               )

      assert :counters.get(probe_ran, 1) == 1
    end

    test "fresh :degraded health does NOT trigger the fast path",
         %{harness: harness, machine: machine} do
      # Degraded means the L2 probe is failing under hysteresis —
      # exactly when we want the readiness probe to re-verify, not
      # skip.
      {:ok, _} =
        Machines.upsert_health(machine, %{
          status: :degraded,
          last_probed_at: DateTime.utc_now(),
          layer: :app,
          consecutive_failures: 1
        })

      probe_ran = :counters.new(1, [:atomics])

      readiness = fn _, _ ->
        :counters.add(probe_ran, 1, 1)
        :ok
      end

      assert :ok =
               Pairing.ensure_paired(harness,
                 ws_caller: fn _url, _token -> {:ok, %{"ok" => true}} end,
                 approver: fn _, _, _, _ -> raise "should not approve" end,
                 sleep: fn _ -> :ok end,
                 readiness: readiness
               )

      assert :counters.get(probe_ran, 1) == 1
    end
  end

  # ── recording helper ─────────────────────────────────────────────

  defp record_calls(fun) do
    pid = self()
    ref = make_ref()

    wrapped = fn args, result ->
      send(pid, {ref, args, result})
      result
    end

    case :erlang.fun_info(fun, :arity) do
      {:arity, 2} ->
        f = fn a, b ->
          result = fun.(a, b)
          wrapped.([a, b], result)
        end

        Process.put({:record_ref, f}, ref)
        f

      {:arity, 3} ->
        f = fn a, b, c ->
          result = fun.(a, b, c)
          wrapped.([a, b, c], result)
        end

        Process.put({:record_ref, f}, ref)
        f

      {:arity, 4} ->
        f = fn a, b, c, d ->
          result = fun.(a, b, c, d)
          wrapped.([a, b, c, d], result)
        end

        Process.put({:record_ref, f}, ref)
        f
    end
  end

  defp recorded_calls(fun) do
    ref = Process.get({:record_ref, fun})
    do_drain(ref, [])
  end

  defp do_drain(ref, acc) do
    receive do
      {^ref, args, result} -> do_drain(ref, [{args, result} | acc])
    after
      0 -> Enum.reverse(acc)
    end
  end
end
