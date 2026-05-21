defmodule Mix.Tasks.BrandTasksTest do
  @moduledoc """
  Mix.raise paths for the `gbrain.brand.{social,wordmark}` tasks
  (no PATH executables → bail). The happy paths shell out to
  `bun` + `rsvg-convert` to regenerate brand SVGs/PNGs and aren't
  CI-friendly.

  `gbrain.brand.fonts` and `gbrain.brand.sketch` are skipped:
    - fonts: hits Google Fonts over the network
    - sketch: uses `System.halt(1)` instead of `Mix.raise`, so it
      can't be tested in-process
  """
  use ExUnit.Case, async: false

  defp without_executable(name, fun) do
    prior = System.get_env("PATH")
    empty = Path.join(System.tmp_dir!(), "no-#{name}-#{System.unique_integer([:positive])}")
    File.mkdir_p!(empty)
    System.put_env("PATH", empty)

    try do
      fun.()
    after
      if prior, do: System.put_env("PATH", prior), else: System.delete_env("PATH")
      File.rm_rf!(empty)
    end
  end

  describe "Mix.Tasks.Gbrain.Brand.Social" do
    test "bun missing on PATH → Mix.raise with install hints" do
      without_executable("bun", fn ->
        assert_raise Mix.Error, ~r/bun.*not on PATH/, fn ->
          Mix.Tasks.Gbrain.Brand.Social.run([])
        end
      end)
    end
  end

  describe "Mix.Tasks.Gbrain.Brand.Wordmark" do
    test "bun missing on PATH → Mix.raise with install hints" do
      without_executable("bun", fn ->
        assert_raise Mix.Error, ~r/bun.*not on PATH/, fn ->
          Mix.Tasks.Gbrain.Brand.Wordmark.run([])
        end
      end)
    end
  end
end
