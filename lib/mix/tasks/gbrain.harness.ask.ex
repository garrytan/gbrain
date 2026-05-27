defmodule Mix.Tasks.Gbrain.Harness.Ask do
  @moduledoc """
  Send a single agent turn into a brain and print the response.
  Bypasses the LiveView chat UI entirely — talks directly to the
  brain's openclaw gateway via `openclaw agent --session-id …`.

      HARNESS=3 mix gbrain.harness.ask "Are you there? One short sentence."
      HARNESS=3 mix gbrain.harness.ask --thinking off "What's the date?"

  Use this when a chat is hanging in the UI and you need to know
  whether the failure is in the LiveView/WS plumbing or in the brain
  itself. If `gbrain.harness.ask` returns a reply, the brain is fine
  and the bug is on the Host side.

  Defaults the session id to `brain-<id>` to land in the same
  conversation the chat UI uses. Override with --session-id.
  """

  use Mix.Task
  use Boundary, top_level?: true, deps: [GBrain]

  @shortdoc "Send one agent turn to a brain and print the reply"

  @switches [thinking: :string, session_id: :string]

  @impl Mix.Task
  def run(args) do
    {opts, rest} = OptionParser.parse!(args, switches: @switches)

    message =
      case rest do
        [] -> Mix.raise(~s|Pass a message, e.g. HARNESS=3 mix gbrain.harness.ask "ping"|)
        parts -> Enum.join(parts, " ")
      end

    Mix.Task.run("app.start")

    harness_id = parse_harness_id()
    harness = GBrain.Harnesses.get(harness_id) || Mix.raise("No harness with id #{harness_id}")

    session_id = opts[:session_id] || "brain-#{harness.id}"

    # No default — if the operator doesn't pass --thinking, openclaw's
    # per-model default fires (adaptive for sonnet-4-6, etc.). The
    # earlier default of "minimal" silently shadowed the brain's
    # configured default and re-created the drift class we engineered
    # out from the stomp.
    thinking_args =
      case opts[:thinking] do
        nil -> []
        value -> ["--thinking", value]
      end

    cmd =
      [
        "openclaw",
        "agent",
        "--session-id",
        session_id
      ] ++ thinking_args ++ ["-m", message]

    case GBrain.Harnesses.exec(harness, cmd) do
      {:ok, output} ->
        IO.write(output)

      {:error, reason} ->
        Mix.raise("ask failed: #{inspect(reason)}")
    end
  end

  defp parse_harness_id do
    case System.get_env("HARNESS") do
      nil ->
        Mix.raise("Pass HARNESS=<id> in the environment.")

      str ->
        case Integer.parse(str) do
          {n, ""} when n > 0 -> n
          _ -> Mix.raise("BRAIN must be a positive integer (got #{inspect(str)})")
        end
    end
  end
end
