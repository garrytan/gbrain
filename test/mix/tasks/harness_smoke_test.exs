defmodule Mix.Tasks.Gbrain.Harness.SmokeTest do
  @moduledoc """
  Wrapper-layer tests for `mix gbrain.harness.smoke`. The four-step
  smoke logic lives in `GBrain.Harnesses.OpenClaw.SmokeTest` and has
  its own real-path tests; this file only verifies the Mix task's
  arg parsing, exit semantics, and output formatting.
  """
  use GBrain.DataCase, async: false

  import GBrain.TestHelpers
  import ExUnit.CaptureIO

  alias Mix.Tasks.Gbrain.Harness.Smoke
  alias GBrain.Infra.Adapters.Stub
  alias GBrain.Inference

  setup do
    prior = System.get_env("HARNESS")
    prev_adapter = Application.get_env(:gbrain, :machine_adapter)
    Application.put_env(:gbrain, :machine_adapter, Stub)
    {:ok, agent} = Stub.start_link()

    on_exit(fn ->
      if prior, do: System.put_env("HARNESS", prior), else: System.delete_env("HARNESS")
      Application.put_env(:gbrain, :machine_adapter, prev_adapter)
      Stub.clear_exec_handler()
    end)

    Process.put(:stub_agent, agent)
    on_exit(fn -> Process.delete(:stub_agent) end)

    :ok
  end

  describe "run/1: arg parsing" do
    test "missing HARNESS env → Mix.raise" do
      System.delete_env("HARNESS")

      assert_raise Mix.Error, ~r/Pass HARNESS=/, fn ->
        Smoke.run([])
      end
    end

    test "non-positive HARNESS → Mix.raise" do
      System.put_env("HARNESS", "0")

      assert_raise Mix.Error, ~r/positive integer/, fn ->
        Smoke.run([])
      end
    end
  end

  describe "run/1: human output" do
    test "happy path prints all four steps with check marks and a result line" do
      harness = harness_with_machine_and_handler()
      System.put_env("HARNESS", Integer.to_string(harness.id))

      out =
        capture_io(fn ->
          Smoke.run(["--poll-timeout-ms", "2000", "--poll-interval-ms", "25"])
        end)

      assert out =~ "Smoke test: brain ##{harness.id}"
      assert out =~ "health"
      assert out =~ "config_parse"
      assert out =~ "inference_fire"
      assert out =~ "inference_row"
      assert out =~ "result: OK"
    end

    test "failed step raises Mix.Error and surfaces the failure reason" do
      harness = harness_fixture(org_fixture())

      {harness, _machine} =
        with_machine(harness, %{adapter: :docker, status: :running, external_id: "mach-smoke-x"})

      # Health step fails immediately.
      Stub.put_exec_handler(fn _ -> {:error, :boom} end)

      System.put_env("HARNESS", Integer.to_string(harness.id))

      assert_raise Mix.Error, ~r/smoke failed: health_check_failed/, fn ->
        capture_io(fn ->
          Smoke.run([])
        end)
      end
    end
  end

  describe "run/1: --json output" do
    test "emits a single JSON object on stdout with all four steps" do
      harness = harness_with_machine_and_handler()
      System.put_env("HARNESS", Integer.to_string(harness.id))

      out =
        capture_io(fn ->
          Smoke.run([
            "--json",
            "--poll-timeout-ms",
            "2000",
            "--poll-interval-ms",
            "25"
          ])
        end)

      payload = Jason.decode!(String.trim(out))

      assert payload["harness_id"] == harness.id
      assert payload["agent"] == "openclaw"
      assert payload["ok"] == true
      assert payload["error"] == nil

      assert payload["steps"]
             |> Enum.map(& &1["step"]) ==
               ["health", "config_parse", "inference_fire", "inference_row"]

      assert payload["steps"]
             |> Enum.map(& &1["ok"]) ==
               [true, true, true, true]
    end
  end

  # ── helpers ───────────────────────────────────────────────────────

  defp harness_with_machine_and_handler do
    harness = harness_fixture(org_fixture())

    {harness, _machine} =
      with_machine(harness, %{adapter: :docker, status: :running, external_id: "mach-smoke"})

    test_pid = self()

    Stub.put_exec_handler(fn cmd ->
      cond do
        match?(["curl" | _], cmd) ->
          {:ok, ~s|{"ok":true,"status":"live"}|}

        match?(["bash", "-c", _], cmd) ->
          [_, _, script] = cmd

          cond do
            String.contains?(script, "nohup openclaw") ->
              spawn(fn ->
                Ecto.Adapters.SQL.Sandbox.allow(GBrain.Repo, test_pid, self())
                Process.sleep(25)

                {:ok, _row} =
                  Inference.record_call({:harness, harness.id}, %{
                    provider: "anthropic",
                    model: "claude-haiku-4-5-20251001",
                    endpoint: "/v1/messages",
                    duration_ms: 42,
                    status: "ok",
                    upstream_status: 200,
                    input_tokens: 100,
                    output_tokens: 5,
                    cost_cents: 0
                  })
              end)

              {:ok, "started pid=12345"}

            true ->
              {:ok, "OK: /data/.openclaw/openclaw.json"}
          end

        true ->
          {:ok, ""}
      end
    end)

    harness
  end
end
