defmodule GBrain.Target.ManifestFilesTest do
  @moduledoc """
  Smoke-loads every committed `targets/<target>/manifest.exs` through
  `Manifest.load!/1`. The validation logic is unit-tested in
  `manifest_test.exs` (over synthetic files in tmp); this file exists
  to prove the *actual* committed files validate.

  Why this matters: the manifest file is loaded at boot, so a typo
  (`gates: [:waitlst]`, an unknown top-level key, the wrong YAML
  shape) deploys silently and crashes the production release on
  startup. Catching it at PR review time is the cheap version.
  """

  use ExUnit.Case, async: true

  alias GBrain.Target.Manifest

  for path <- Path.wildcard("targets/*/manifest.exs") do
    target = path |> Path.dirname() |> Path.basename()

    @target target
    test "targets/#{target}/manifest.exs parses + validates" do
      result = Manifest.load!(@target)

      assert is_list(result.gates)
      assert is_list(result.waitlist_auto_approve)
      assert Enum.all?(result.gates, &is_atom/1)
      assert Enum.all?(result.waitlist_auto_approve, &is_binary/1)
    end
  end

  test "the wildcard found at least one manifest (sanity)" do
    # If targets/ gets restructured and the wildcard returns [], the
    # generated tests above pass vacuously. Catch that here.
    assert Path.wildcard("targets/*/manifest.exs") != []
  end
end
