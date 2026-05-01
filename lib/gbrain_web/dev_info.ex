defmodule GBrainWeb.DevInfo do
  @moduledoc """
  Tiny helpers for surfacing build context on dev-only pages
  (the `/dev` console and the cmd+K-toggled status bar): the
  current git branch and the workspace folder name.

  No gating logic — callers already live behind the `:dev_routes`
  compile flag.
  """

  def git_branch do
    case System.cmd("git", ["rev-parse", "--abbrev-ref", "HEAD"], stderr_to_stdout: true) do
      {out, 0} -> String.trim(out)
      _ -> "unknown"
    end
  end

  def workspace_name, do: File.cwd!() |> Path.basename()
end
