defmodule Mix.Tasks.Gbrain.Harness.NetcheckTest do
  @moduledoc """
  Mix-task surface for harness.netcheck. The happy path needs a
  live brain on the platform's private network; here we pin both
  the pre-network bails and the actual probe branches:

    - missing HARNESS env → Mix.raise
    - unknown harness id → Mix.raise
    - harness with no endpoint → prints 'no endpoint' diag block
    - harness with unparseable endpoint_url → 'no endpoint: unparseable'
    - harness whose machine endpoint_url points at 127.0.0.1:1 →
      DNS resolves to 127.0.0.1, TCP fails with econnrefused, and
      HTTP /health fails with a transport error.

  Probes hit real sockets to a closed port — fast, deterministic,
  no mocks of internal modules.
  """
  use GBrain.DataCase, async: false

  import ExUnit.CaptureIO
  import GBrain.TestHelpers

  alias GBrain.Machines.Machine
  alias GBrain.Repo
  alias Mix.Tasks.Gbrain.Harness.Netcheck

  setup do
    prior = System.get_env("HARNESS")

    on_exit(fn ->
      if prior, do: System.put_env("HARNESS", prior), else: System.delete_env("HARNESS")
    end)

    :ok
  end

  describe "run/1" do
    test "missing HARNESS → Mix.raise" do
      System.delete_env("HARNESS")

      assert_raise Mix.Error, ~r/HARNESS/, fn ->
        Netcheck.run([])
      end
    end

    test "unknown harness id → Mix.raise" do
      System.put_env("HARNESS", "999999")

      assert_raise Mix.Error, ~r/No harness with id/, fn ->
        Netcheck.run([])
      end
    end

    test "harness with no endpoint → prints 'no endpoint' block" do
      harness = harness_fixture(org_fixture(), name: "no-endpoint-brain")
      System.put_env("HARNESS", Integer.to_string(harness.id))

      out =
        capture_io(fn ->
          Mix.shell(Mix.Shell.IO)
          Netcheck.run([])
        end)

      assert out =~ "Endpoint"
      assert out =~ "no endpoint"
      assert out =~ "mix gbrain.harness.compute HARNESS=#{harness.id}"
    end

    test "harness with unparseable endpoint_url → 'no endpoint: unparseable'" do
      harness = harness_fixture(org_fixture(), name: "garbage-endpoint")
      {_harness, machine} = with_machine(harness)

      # `URI.parse/1` on a bare token yields host: nil, port: nil —
      # hits the {:error, "endpoint_url unparseable: …"} branch in
      # extract_endpoint/1.
      {:ok, _} =
        machine
        |> Machine.endpoint_url_changeset("garbage")
        |> Repo.update()

      System.put_env("HARNESS", Integer.to_string(harness.id))

      out =
        capture_io(fn ->
          Mix.shell(Mix.Shell.IO)
          Netcheck.run([])
        end)

      assert out =~ "no endpoint"
      assert out =~ "unparseable"
      assert out =~ "garbage"
    end

    test "endpoint at 127.0.0.1:1 → DNS resolves, TCP econnrefused, HTTP transport error" do
      harness = harness_fixture(org_fixture(), name: "closed-port-brain")
      {_harness, machine} = with_machine(harness)

      # Port 1 (`tcpmux`) is reserved-but-not-listening on essentially
      # every dev box. Connecting to it returns :econnrefused fast,
      # which is exactly the failure shape we want the probe branches
      # to render.
      {:ok, _} =
        machine
        |> Machine.endpoint_url_changeset("http://127.0.0.1:1")
        |> Repo.update()

      System.put_env("HARNESS", Integer.to_string(harness.id))

      out =
        capture_io(fn ->
          Mix.shell(Mix.Shell.IO)
          Netcheck.run([])
        end)

      # Endpoint section parses host + port out of the URL.
      assert out =~ "Endpoint"
      assert out =~ "host"
      assert out =~ "127.0.0.1"
      assert out =~ "port"

      # DNS — `127.0.0.1` has no AAAA record, so the v6 lookup falls
      # through and the v4 fallback returns the loopback. The probe
      # labels that path "inet (v6 not found)".
      assert out =~ "DNS"
      assert out =~ "inet (v6 not found)"
      assert out =~ "addrs"
      assert out =~ "127.0.0.1"

      # TCP — closed-port connect fails fast with :econnrefused.
      assert out =~ "TCP"
      assert out =~ "target"
      assert out =~ "127.0.0.1:1"
      assert out =~ "error"
      assert out =~ "econnrefused"

      # HTTP — Req raises a TransportError trying to reach the same
      # closed port; the probe prints the full URL and `after_ms`.
      assert out =~ "HTTP /health"
      assert out =~ "http://127.0.0.1:1/health"
      assert out =~ "after_ms"
    end
  end
end
