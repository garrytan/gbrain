defmodule GBrain.Harnesses.OpenClaw.SmokeTestTest do
  @moduledoc """
  Real-path tests for the openclaw smoke. We run through
  `GBrain.Harnesses.SmokeTest.run/2` (the dispatcher) so the routing
  layer is also exercised — there's no separate dispatcher-only test.

  The Stub adapter's `exec/3` is driven by a per-test handler installed
  with `Stub.put_exec_handler/1`, which lets each test script the
  four-stage exec sequence the smoke walks. The `inference_usage` row
  is inserted directly via `GBrain.Inference.record_call/2` so we
  exercise the actual schema + insert path; the test isn't relying on
  the proxy.
  """
  use GBrain.DataCase, async: false

  alias GBrain.Harnesses.SmokeTest
  alias GBrain.Infra.Adapters.Stub
  alias GBrain.Inference

  import GBrain.TestHelpers

  @health_body ~s|{"ok":true,"status":"live"}|
  @reply "ack."

  setup do
    prev_adapter = Application.get_env(:gbrain, :machine_adapter)
    Application.put_env(:gbrain, :machine_adapter, Stub)
    {:ok, agent} = Stub.start_link()

    on_exit(fn ->
      Application.put_env(:gbrain, :machine_adapter, prev_adapter)
      Stub.clear_exec_handler()
    end)

    harness = harness_fixture(org_fixture())

    {harness, _machine} =
      with_machine(harness, %{adapter: :docker, status: :running, external_id: "mach-smoke"})

    Stub.with_agent(agent, fn -> :ok end)
    Process.put(:stub_agent, agent)

    on_exit(fn -> Process.delete(:stub_agent) end)

    {:ok, harness: harness, agent: agent}
  end

  # Default handler: every step succeeds. The config-parse and
  # inference-fire steps both arrive as `["bash", "-c", script]`;
  # the test disambiguates by looking at the script for the openclaw
  # call. The inference-fire branch insert the inference_usage row
  # asynchronously to mirror production timing (the proxy writes the
  # row out-of-band of the openclaw exec).
  defp install_success_handler(harness, opts \\ []) do
    test_pid = self()

    Stub.put_exec_handler(fn cmd ->
      cond do
        match?(["curl" | _], cmd) ->
          {:ok, @health_body}

        match?(["bash", "-c", _], cmd) ->
          [_, _, script] = cmd

          cond do
            String.contains?(script, "nohup openclaw") ->
              # Fire-and-forget: schedule a row insertion to mirror what
              # the proxy does asynchronously when the call lands.
              delay_ms = Keyword.get(opts, :row_delay_ms, 50)
              row_attrs = Keyword.get(opts, :row_attrs, default_row_attrs())

              spawn(fn ->
                allow_sandbox(test_pid)
                Process.sleep(delay_ms)
                {:ok, _row} = Inference.record_call({:harness, harness.id}, row_attrs)
              end)

              {:ok, "started pid=12345\n"}

            true ->
              # config_parse script
              {:ok,
               Enum.map_join(
                 [
                   "/data/.openclaw/openclaw.json",
                   "/data/.openclaw/agents/main/agent/auth-profiles.json"
                 ],
                 "\n",
                 &"OK: #{&1}"
               )}
          end

        true ->
          {:ok, ""}
      end
    end)

    _ = @reply
  end

  defp default_row_attrs do
    %{
      provider: "anthropic",
      model: "claude-haiku-4-5-20251001",
      endpoint: "/v1/messages",
      duration_ms: 42,
      status: "ok",
      upstream_status: 200,
      input_tokens: 100,
      output_tokens: 5,
      cache_read_input_tokens: 90,
      cost_cents: 0
    }
  end

  # Lets the spawned helper proc share the test's DB sandbox owner so
  # the insert lands in the same transaction the test will read from.
  defp allow_sandbox(test_pid) do
    Ecto.Adapters.SQL.Sandbox.allow(GBrain.Repo, test_pid, self())
  end

  describe "happy path" do
    test "all four steps pass; returns {:ok, result} with one step per check",
         %{harness: harness} do
      install_success_handler(harness)

      assert {:ok, result} =
               SmokeTest.run(harness.id, poll_timeout_ms: 5_000, poll_interval_ms: 25)

      assert result.harness_id == harness.id
      assert result.agent == :openclaw
      assert length(result.steps) == 4
      assert Enum.all?(result.steps, & &1.ok)

      assert Enum.map(result.steps, & &1.step) == [
               :health,
               :config_parse,
               :inference_fire,
               :inference_row
             ]

      [_, _, _, row_step] = result.steps
      assert row_step.detail.upstream_status == 200
      assert row_step.detail.model == "claude-haiku-4-5-20251001"
      assert row_step.detail.status == "ok"
      assert result.duration_ms >= 0
    end
  end

  describe "step 1: health" do
    test "returns :health_check_failed when curl exits non-zero",
         %{harness: harness} do
      Stub.put_exec_handler(fn
        ["curl" | _] -> {:error, %{exit_status: 22, stderr: "Failed connect to ..."}}
        _ -> {:ok, ""}
      end)

      assert {:error, :health_check_failed, result} = SmokeTest.run(harness.id)
      assert [%{step: :health, ok: false}] = result.steps
    end

    test "returns :health_check_failed when body lacks the ok marker",
         %{harness: harness} do
      Stub.put_exec_handler(fn
        ["curl" | _] -> {:ok, "<html>nope</html>"}
        _ -> {:ok, ""}
      end)

      assert {:error, :health_check_failed, _result} = SmokeTest.run(harness.id)
    end
  end

  describe "step 2: config_parse" do
    test "returns :config_parse_failed when a config file is missing",
         %{harness: harness} do
      Stub.put_exec_handler(fn
        ["curl" | _] -> {:ok, @health_body}
        ["bash", "-c", _] -> {:ok, "MISSING: /data/.openclaw/openclaw.json"}
        _ -> {:ok, ""}
      end)

      assert {:error, :config_parse_failed, result} = SmokeTest.run(harness.id)
      assert [_health, %{step: :config_parse, ok: false}] = result.steps
    end

    test "returns :config_parse_failed when JSON is invalid",
         %{harness: harness} do
      Stub.put_exec_handler(fn
        ["curl" | _] -> {:ok, @health_body}
        ["bash", "-c", _] -> {:ok, "INVALID: /data/.openclaw/openclaw.json"}
        _ -> {:ok, ""}
      end)

      assert {:error, :config_parse_failed, _result} = SmokeTest.run(harness.id)
    end
  end

  describe "step 3: inference_fire" do
    # Fire-and-forget by design: smoke launches openclaw in the
    # background and lets step 4 poll for the row. So failure at
    # step 3 is now restricted to "the launch itself failed" (exec
    # returned an error tuple). A blank reply isn't a failure mode
    # because we never wait for the reply.

    test "returns :inference_fire_failed when the background-launch exec errors",
         %{harness: harness} do
      # First two steps succeed; third (the background launch script
      # that contains "nohup openclaw ...") fails.
      Stub.put_exec_handler(fn
        ["curl" | _] ->
          {:ok, @health_body}

        ["bash", "-c", script] ->
          if String.contains?(script, "nohup openclaw") do
            {:error, :exec_timeout}
          else
            {:ok, "OK: /data/.openclaw/openclaw.json"}
          end

        _ ->
          {:ok, ""}
      end)

      assert {:error, :inference_fire_failed, result} = SmokeTest.run(harness.id)
      assert [_h, _c, %{step: :inference_fire, ok: false}] = result.steps
    end
  end

  describe "step 4: inference_row" do
    test "returns :inference_row_missing when no row appears within the timeout",
         %{harness: harness} do
      # All three earlier exec calls succeed (so we reach step 4), but
      # nothing ever writes the inference_usage row.
      Stub.put_exec_handler(fn
        ["curl" | _] -> {:ok, @health_body}
        ["bash", "-c", _] -> {:ok, "OK: /data/.openclaw/openclaw.json\nstarted pid=42"}
        _ -> {:ok, ""}
      end)

      assert {:error, :inference_row_missing, result} =
               SmokeTest.run(harness.id, poll_timeout_ms: 100, poll_interval_ms: 25)

      assert [_, _, _, %{step: :inference_row, ok: false}] = result.steps
    end

    test "returns :inference_row_not_ok when the row has status != ok",
         %{harness: harness} do
      install_success_handler(harness,
        row_attrs:
          Map.merge(default_row_attrs(), %{
            status: "upstream_error",
            upstream_status: 500
          })
      )

      assert {:error, :inference_row_not_ok, result} =
               SmokeTest.run(harness.id, poll_timeout_ms: 2_000, poll_interval_ms: 25)

      assert [_, _, _, %{step: :inference_row, ok: false, detail: detail}] = result.steps
      assert detail.status == "upstream_error"
    end

    test "returns :inference_row_not_ok on non-2xx upstream_status",
         %{harness: harness} do
      install_success_handler(harness,
        row_attrs: Map.merge(default_row_attrs(), %{upstream_status: 502})
      )

      assert {:error, :inference_row_not_ok, _result} =
               SmokeTest.run(harness.id, poll_timeout_ms: 2_000, poll_interval_ms: 25)
    end
  end

  describe "dispatcher: SmokeTest.run/2" do
    test "returns :harness_not_found for a missing brain id" do
      assert {:error, :harness_not_found, %{harness_id: 99_999_999}} =
               SmokeTest.run(99_999_999)
    end

    test "no-machine harness: surfaces the underlying adapter error",
         %{} do
      harness = harness_fixture(org_fixture())

      # No machine attached -> Harnesses.exec returns {:error, :no_machine},
      # which surfaces at step 1 (health).
      assert {:error, :health_check_failed, result} = SmokeTest.run(harness.id)
      assert [%{step: :health, ok: false, detail: detail}] = result.steps
      assert detail =~ "no_machine"
    end
  end
end
