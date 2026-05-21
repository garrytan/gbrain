defmodule GBrainWeb.DevInfoTest do
  @moduledoc """
  Dev-only build-context helpers for the /dev console + status bar.
  """

  use ExUnit.Case, async: true

  alias GBrainWeb.DevInfo

  describe "git_branch/0" do
    test "returns a non-empty string (current branch or 'unknown')" do
      result = DevInfo.git_branch()
      assert is_binary(result)
      assert result != ""
    end
  end

  describe "workspace_name/0" do
    test "returns the basename of the current directory" do
      assert DevInfo.workspace_name() == File.cwd!() |> Path.basename()
    end
  end
end
