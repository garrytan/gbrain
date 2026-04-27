defmodule GBrainWeb.DevToolbar do
  @moduledoc """
  Gate for the dev-only login bypass + floating toolbar.

  On when we're in dev *or* when DEV_TOOLBAR env var is set (useful for
  one-off staging debugging). Never on in prod unless explicitly opted in.
  """

  # Compile-time gate on the same `:dev_routes` flag the dev controller
  # routes use (set in dev.exs only). Off in test so the toolbar HTML
  # doesn't pollute LiveView assertions, off in prod by default.
  # Set DEV_TOOLBAR=1 to force-enable for one-off staging debugging.
  @compile_time_enabled Application.compile_env(:gbrain, :dev_routes, false)

  def enabled? do
    @compile_time_enabled or System.get_env("DEV_TOOLBAR") in ["1", "true"]
  end

  def git_branch do
    case System.cmd("git", ["rev-parse", "--abbrev-ref", "HEAD"], stderr_to_stdout: true) do
      {out, 0} -> String.trim(out)
      _ -> "unknown"
    end
  end

  def workspace_name do
    File.cwd!() |> Path.basename()
  end
end
