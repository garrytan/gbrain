defmodule GBrainWeb.Workspace.LoadError do
  @moduledoc """
  Tiny helper for the "we tried to load brain data and the agent
  threw an error" branch on the workspace LiveViews. Two concerns
  in one:

    1. Log the raw reason at `:error` so Sentry picks it up via the
       configured logger handler. Includes harness id + surface tag
       so we can find them later.
    2. Return a generic, user-safe fallback string — never leak the
       gbrain stderr, WASM messages, Postgrex queries, or anything
       that names internal modules.

  Use:

      case Harnesses.list_entities(harness, …) do
        {:ok, rows} -> …
        {:error, reason} ->
          msg = LoadError.report(reason, harness, :people)
          assign(socket, :load_error, msg)
      end
  """

  require Logger

  alias GBrain.Secrets

  @generic "Couldn't reach this brain right now. Try again in a moment."

  @doc """
  Log the reason to Sentry (via Logger.error) and return a generic
  user-facing string. Returns `@generic` always — the caller's UI is
  the same shape regardless of the failure kind.
  """
  @spec report(term(), map() | nil, atom()) :: String.t()
  def report(reason, harness, surface) when is_atom(surface) do
    redacted = reason |> inspect() |> Secrets.redact()
    harness_id = if is_map(harness), do: Map.get(harness, :id), else: nil

    Logger.error(
      "[workspace/#{surface}] load failed: #{redacted}",
      harness_id: harness_id,
      surface: surface
    )

    @generic
  end
end
