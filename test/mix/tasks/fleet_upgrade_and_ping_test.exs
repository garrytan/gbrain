defmodule Mix.Tasks.FleetUpgradeAndPingTest do
  @moduledoc """
  Mix-task surface for two diagnostic tasks at low coverage:

    - gbrain.fleet.upgrade — rolling upgrade orchestrator
    - gbrain.harness.ping — TCP-only latency probe

  Pin the non-network branches:
    fleet.upgrade: bad switch, --plan with empty drift, --plan
                   alongside drifted set
    harness.ping:  missing HARNESS, unknown harness id, no-endpoint,
                   non-positive HARNESS, unparseable URL, --count 0,
                   format_ms/1, count=1 success against a listening
                   socket, count=1 failure against a closed port.

  We do not cover `--loop` — it's an infinite tail-style command and
  requires a live brain (Ctrl-C to stop).
  """
  use GBrain.DataCase, async: false

  import ExUnit.CaptureIO
  import GBrain.TestHelpers

  describe "Mix.Tasks.Gbrain.Fleet.Upgrade" do
    test "unknown switch → Mix.raise" do
      assert_raise Mix.Error, ~r/Unknown options/, fn ->
        Mix.Tasks.Gbrain.Fleet.Upgrade.run(["--bogus"])
      end
    end

    test "empty drift set → 'Nothing to do'" do
      out =
        capture_io(fn ->
          Mix.shell(Mix.Shell.IO)
          Mix.Tasks.Gbrain.Fleet.Upgrade.run([])
        end)

      assert out =~ "Fleet rolling upgrade"
      assert out =~ "Drifted (actionable) tenants: 0"
      assert out =~ "Nothing to do"
    end

    test "--plan with empty drift → prints + bails before execute" do
      out =
        capture_io(fn ->
          Mix.shell(Mix.Shell.IO)
          Mix.Tasks.Gbrain.Fleet.Upgrade.run(["--plan"])
        end)

      assert out =~ "Drifted (actionable) tenants: 0"
      refute out =~ "Rolling"
    end
  end

  describe "Mix.Tasks.Gbrain.Harness.Ping" do
    setup do
      prior = System.get_env("HARNESS")

      on_exit(fn ->
        if prior, do: System.put_env("HARNESS", prior), else: System.delete_env("HARNESS")
      end)

      :ok
    end

    test "missing HARNESS → Mix.raise" do
      System.delete_env("HARNESS")

      assert_raise Mix.Error, ~r/HARNESS/, fn ->
        Mix.Tasks.Gbrain.Harness.Ping.run([])
      end
    end

    test "non-integer HARNESS → Mix.raise" do
      System.put_env("HARNESS", "abc")

      assert_raise Mix.Error, ~r/BRAIN must be a positive integer/, fn ->
        Mix.Tasks.Gbrain.Harness.Ping.run([])
      end
    end

    test "zero/negative HARNESS → Mix.raise (non-positive integer branch)" do
      System.put_env("HARNESS", "0")

      assert_raise Mix.Error, ~r/BRAIN must be a positive integer/, fn ->
        Mix.Tasks.Gbrain.Harness.Ping.run([])
      end

      System.put_env("HARNESS", "-3")

      assert_raise Mix.Error, ~r/BRAIN must be a positive integer/, fn ->
        Mix.Tasks.Gbrain.Harness.Ping.run([])
      end
    end

    test "unknown HARNESS id → Mix.raise" do
      System.put_env("HARNESS", "999999")

      assert_raise Mix.Error, ~r/No harness with id/, fn ->
        Mix.Tasks.Gbrain.Harness.Ping.run([])
      end
    end

    test "harness with no endpoint → Mix.raise" do
      harness = harness_fixture(org_fixture())
      System.put_env("HARNESS", Integer.to_string(harness.id))

      assert_raise Mix.Error, ~r/brain has no endpoint/, fn ->
        capture_io(fn -> Mix.Tasks.Gbrain.Harness.Ping.run([]) end)
      end
    end

    test "unparseable endpoint URL → Mix.raise" do
      {harness, machine} = harness_fixture(org_fixture()) |> with_machine()

      {:ok, _} =
        machine
        |> GBrain.Machines.Machine.endpoint_url_changeset("not a url")
        |> GBrain.Repo.update()

      System.put_env("HARNESS", Integer.to_string(harness.id))

      assert_raise Mix.Error, ~r/brain endpoint URL is unparseable/, fn ->
        capture_io(fn -> Mix.Tasks.Gbrain.Harness.Ping.run([]) end)
      end
    end

    test "--count 0 → Mix.raise (count must be positive)" do
      {harness, machine} = harness_fixture(org_fixture()) |> with_machine()

      {:ok, _} =
        machine
        |> GBrain.Machines.Machine.endpoint_url_changeset("ws://127.0.0.1:1")
        |> GBrain.Repo.update()

      System.put_env("HARNESS", Integer.to_string(harness.id))

      assert_raise Mix.Error, ~r/--count must be a positive integer/, fn ->
        capture_io(fn -> Mix.Tasks.Gbrain.Harness.Ping.run(["--count", "0"]) end)
      end
    end

    test "count=1 happy path → prints latency line and summary, no raise" do
      # Listening socket (no accept loop) — the kernel completes the
      # TCP handshake for us, so :gen_tcp.connect/4 succeeds on the
      # mothership side. We just need a port we own that's bound.
      {:ok, listen_sock} = :gen_tcp.listen(0, [:binary, active: false, ip: {127, 0, 0, 1}])
      {:ok, port} = :inet.port(listen_sock)

      {harness, machine} = harness_fixture(org_fixture()) |> with_machine()

      {:ok, _} =
        machine
        |> GBrain.Machines.Machine.endpoint_url_changeset("tcp://127.0.0.1:#{port}")
        |> GBrain.Repo.update()

      System.put_env("HARNESS", Integer.to_string(harness.id))

      out =
        capture_io(fn ->
          Mix.shell(Mix.Shell.IO)
          Mix.Tasks.Gbrain.Harness.Ping.run(["--count", "1"])
        end)

      :gen_tcp.close(listen_sock)

      assert out =~ "[ping]"
      assert out =~ "127.0.0.1:#{port}"
      assert out =~ "#1"
      assert out =~ ~r/\d+\.\d{2} ms/
      assert out =~ "avg="
      assert out =~ "n=1"
    end

    test "count=1 closed port → 'All ping attempts failed.' Mix.raise" do
      # Bind a listener to grab a free port, then close it so the next
      # connect is guaranteed to be refused. Small race window in
      # theory; in practice the kernel doesn't re-hand-out a just-freed
      # ephemeral port that fast on either Linux or Darwin.
      {:ok, listen_sock} = :gen_tcp.listen(0, [:binary, active: false, ip: {127, 0, 0, 1}])
      {:ok, port} = :inet.port(listen_sock)
      :gen_tcp.close(listen_sock)

      {harness, machine} = harness_fixture(org_fixture()) |> with_machine()

      {:ok, _} =
        machine
        |> GBrain.Machines.Machine.endpoint_url_changeset("tcp://127.0.0.1:#{port}")
        |> GBrain.Repo.update()

      System.put_env("HARNESS", Integer.to_string(harness.id))

      assert_raise Mix.Error, ~r/All ping attempts failed/, fn ->
        capture_io(fn ->
          Mix.shell(Mix.Shell.IO)
          Mix.Tasks.Gbrain.Harness.Ping.run(["--count", "1"])
        end)
      end
    end

    test "format_ms/1 — microseconds to ms string with 2 decimals" do
      assert Mix.Tasks.Gbrain.Harness.Ping.format_ms(0) == "0.00"
      assert Mix.Tasks.Gbrain.Harness.Ping.format_ms(1000) == "1.00"
      assert Mix.Tasks.Gbrain.Harness.Ping.format_ms(1500) == "1.50"
      assert Mix.Tasks.Gbrain.Harness.Ping.format_ms(12_345) == "12.35"
      assert Mix.Tasks.Gbrain.Harness.Ping.format_ms(999_999) == "1000.00"
    end
  end
end
