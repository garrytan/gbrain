defmodule Mix.Tasks.Gbrain.WipeTest do
  @moduledoc """
  Mix-task surface for `mix gbrain.wipe`. The body delegates to
  `GBrain.Wipe.run/1` (already covered in Round 31). This file
  pins the Mix-only branches:

    - 'Nothing to wipe' when DB is empty and --reconcile not passed
    - production-target refuse without CONFIRM=yes
    - mode-header includes 'target=' + count
  """
  use GBrain.DataCase, async: false

  import ExUnit.CaptureIO

  alias Mix.Tasks.Gbrain.Wipe

  setup do
    prior_target = Application.get_env(:gbrain, :target)
    prior_confirm = System.get_env("CONFIRM")

    on_exit(fn ->
      if prior_target,
        do: Application.put_env(:gbrain, :target, prior_target),
        else: Application.delete_env(:gbrain, :target)

      if prior_confirm do
        System.put_env("CONFIRM", prior_confirm)
      else
        System.delete_env("CONFIRM")
      end
    end)

    :ok
  end

  describe "run/1" do
    test "empty DB + no --reconcile → 'Nothing to wipe'" do
      Application.put_env(:gbrain, :target, "dev")

      out =
        capture_io(fn ->
          Mix.shell(Mix.Shell.IO)
          Wipe.run([])
        end)

      assert out =~ "Wipe plan (target=dev)"
      assert out =~ "Harnesses: 0"
      assert out =~ "Nothing to wipe"
    end

    test "production target without CONFIRM=yes → Mix.raise" do
      Application.put_env(:gbrain, :target, "production")
      System.delete_env("CONFIRM")

      # The harness count needs to be > 0 to trigger confirm_or_abort
      # — empty DB short-circuits to "Nothing to wipe" first. Insert
      # a row to force the path.
      import GBrain.TestHelpers
      _ = harness_fixture(org_fixture())

      assert_raise Mix.Error, ~r/PRODUCTION without CONFIRM=yes/, fn ->
        capture_io(fn ->
          Mix.shell(Mix.Shell.IO)
          Wipe.run([])
        end)
      end
    end
  end
end
