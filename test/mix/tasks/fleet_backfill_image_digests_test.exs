defmodule Mix.Tasks.Gbrain.Fleet.BackfillImageDigestsTest do
  @moduledoc """
  Covers the one-shot backfill task that walks every `machines` row,
  reads the platform's resolved digest, and stamps the
  content-addressed string back onto `machine.image_ref`. The task
  must be idempotent — re-running it on rows that already carry a
  digest is a no-op.

  These tests drive the per-row `process_machine/2` directly so we
  don't have to stand up the full Mix.Task.run plumbing per case.
  """
  use GBrain.DataCase, async: false

  import GBrain.TestHelpers

  alias Mix.Tasks.Gbrain.Fleet.BackfillImageDigests
  alias GBrain.Machines

  describe "process_machine/2 — dry-run" do
    test "rows without an external_id are skipped (never provisioned)" do
      machine = machine_fixture(%{status: :pending})
      refute machine.external_id

      assert ExUnit.CaptureIO.capture_io(fn ->
               Mix.shell(Mix.Shell.IO)
               assert :skipped = BackfillImageDigests.process_machine(machine, false)
             end) =~ "no external_id"
    end

    test "rows whose image_ref already carries a digest are skipped (idempotent)" do
      machine =
        machine_fixture(%{status: :running, external_id: "mach_x"})
        |> set_image_ref!("registry.fly.io/runtime:latest@sha256:abc")

      out =
        ExUnit.CaptureIO.capture_io(fn ->
          Mix.shell(Mix.Shell.IO)
          assert :skipped = BackfillImageDigests.process_machine(machine, false)
        end)

      assert out =~ "already digest-pinned"
    end
  end

  describe "process_machine/2 — apply mode" do
    test "stamps the resolved image_ref from the adapter snapshot onto the row" do
      # The Stub adapter's `inspect_machine` returns `image_ref:
      # "stub-image"` and no `image_digest` — that mirrors a Docker
      # dev adapter where the resolved ref is whatever the runtime
      # platform pulled. The task should pass it through verbatim.
      machine = machine_fixture(%{status: :running, external_id: "mach_x"})

      ExUnit.CaptureIO.capture_io(fn ->
        Mix.shell(Mix.Shell.IO)

        with_stub_agent(fn ->
          assert :touched = BackfillImageDigests.process_machine(machine, true)
        end)
      end)

      assert Machines.get(machine.id).image_ref == "stub-image"
    end

    test "rerunning the task on an already-stamped row is a no-op (idempotent)" do
      # The whole point of the task being safe to run repeatedly on
      # every target. The second run must not double-write or
      # corrupt the digest already in place.
      machine =
        machine_fixture(%{status: :running, external_id: "mach_x"})
        |> set_image_ref!("registry.fly.io/runtime:latest@sha256:already")

      ExUnit.CaptureIO.capture_io(fn ->
        Mix.shell(Mix.Shell.IO)

        with_stub_agent(fn ->
          assert :skipped = BackfillImageDigests.process_machine(machine, true)
        end)
      end)

      # Unchanged — the row still carries the original digest.
      assert Machines.get(machine.id).image_ref ==
               "registry.fly.io/runtime:latest@sha256:already"
    end
  end

  defp set_image_ref!(machine, ref) do
    machine
    |> GBrain.Machines.Machine.image_ref_changeset(ref)
    |> GBrain.Repo.update!()
  end

  # The Stub adapter holds per-process state in `Process.get(:stub_agent)`.
  # Spin a fresh agent for each test that drives the adapter.
  defp with_stub_agent(fun) do
    {:ok, agent} = GBrain.Infra.Adapters.Stub.start_link()
    GBrain.Infra.Adapters.Stub.with_agent(agent, fun)
  end
end
