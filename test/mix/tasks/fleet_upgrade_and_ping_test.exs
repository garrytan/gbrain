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

  alias GBrain.Machines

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

    test "--plan with 3 drifted machines → preview prints wave plan + drifted set" do
      org = org_fixture()

      # Three drifted harnesses: machines stamped with a non-matching
      # image_ref so Fleet.fleet_drift_status/0 classifies them :drifted.
      # Names chosen so deterministic (kind, owner_id) sort = insertion order.
      for {name, ext_id} <- [{"Alpha", "mach-a"}, {"Beta", "mach-b"}, {"Gamma", "mach-c"}] do
        h = harness_fixture(org, name: name)
        {_h, m} = with_machine(h, %{status: :running, external_id: ext_id})
        {:ok, _} = Machines.store_image_ref(m, "stale-image:#{ext_id}")
      end

      out =
        capture_io(fn ->
          Mix.shell(Mix.Shell.IO)
          Mix.Tasks.Gbrain.Fleet.Upgrade.run(["--plan"])
        end)

      # actionable_drift returned 3 rows; preview header reflects the count.
      assert out =~ "Drifted (actionable) tenants: 3"

      # Preview prints the wave-cap table for every wave 1..4. wave_cap
      # math for total=3:  w1=1, w2=max(div(3*5,100), 2)|>min(3)=2,
      # w3=max(div(3*25,100), 5)|>min(3)=3, w4=3.
      assert out =~ "Wave plan:"
      assert out =~ ~r/wave 1: through 1 of 3/
      assert out =~ ~r/wave 2: through 2 of 3/
      assert out =~ ~r/wave 3: through 3 of 3/
      assert out =~ ~r/wave 4: through 3 of 3/

      # Drifted-set listing carries each harness name + a running→expected
      # arrow with the bogus image_ref we stamped.
      assert out =~ "Drifted set (deterministic order):"
      assert out =~ "harness"
      assert out =~ "Alpha"
      assert out =~ "Beta"
      assert out =~ "Gamma"
      assert out =~ "stale-image:mach-a"
      assert out =~ "→ expected="

      # --plan suppresses execute() — no wave-roll output should appear.
      assert out =~ "plan mode"
      refute out =~ "rolling :harness"
      refute out =~ "Wave 1 (1 machines)"
      refute out =~ "All waves complete"
    end

    test "--plan with 1 drifted machine pins single-row wave_cap edges" do
      org = org_fixture()
      h = harness_fixture(org, name: "Solo")
      {_h, m} = with_machine(h, %{status: :running, external_id: "mach-solo"})
      {:ok, _} = Machines.store_image_ref(m, "stale-solo:abc")

      out =
        capture_io(fn ->
          Mix.shell(Mix.Shell.IO)
          Mix.Tasks.Gbrain.Fleet.Upgrade.run(["--plan"])
        end)

      assert out =~ "Drifted (actionable) tenants: 1"
      # All four waves collapse to "1 of 1" — wave_cap clamps min() to total.
      assert out =~ ~r/wave 1: through 1 of 1/
      assert out =~ ~r/wave 2: through 1 of 1/
      assert out =~ ~r/wave 3: through 1 of 1/
      assert out =~ ~r/wave 4: through 1 of 1/
      assert out =~ "Solo"
      assert out =~ "stale-solo:abc"
    end

    test "aligned + unknown machines do not show in preview" do
      org = org_fixture()
      expected = GBrain.Plans.get("explorer").docker.image

      # Aligned: image_ref matches the plan exactly.
      aligned = harness_fixture(org, name: "Aligned")
      {_h, am} = with_machine(aligned, %{status: :running, external_id: "mach-aligned"})
      {:ok, _} = Machines.store_image_ref(am, expected)

      # Unknown: machine present but no image_ref stamped.
      unknown = harness_fixture(org, name: "Unknown")
      {_h, _um} = with_machine(unknown, %{status: :running, external_id: "mach-unknown"})

      # Drifted: real signal — only this one should appear in the preview set.
      drifted = harness_fixture(org, name: "Drifty")
      {_h, dm} = with_machine(drifted, %{status: :running, external_id: "mach-drift"})
      {:ok, _} = Machines.store_image_ref(dm, "stale-drift:xyz")

      out =
        capture_io(fn ->
          Mix.shell(Mix.Shell.IO)
          Mix.Tasks.Gbrain.Fleet.Upgrade.run(["--plan"])
        end)

      assert out =~ "Drifted (actionable) tenants: 1"
      assert out =~ "Drifty"
      assert out =~ "stale-drift:xyz"
      # The aligned + unknown owners are filtered out by actionable_drift.
      refute out =~ "Aligned"
      refute out =~ "Unknown"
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
