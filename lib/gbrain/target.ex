defmodule GBrain.Target do
  @moduledoc """
  Runtime accessor for the current deploy target and its active gates.

  A "target" is a deploy destination — `dev` (local), `staging`,
  `production`. Each target has an optional manifest that lists the
  active gates. See `GBrain.Target.Manifest`.

  This module is the read-side of that data: anywhere in the app
  that needs to know "what target am I running on?" or "is the
  waitlist gate active?" calls `current/0` or `gate?/1`.

  Both come from `Application.get_env(:gbrain, ...)` populated at
  boot in `config/runtime.exs`. They never change at runtime; flipping
  a gate requires editing a manifest file and redeploying.
  """

  @doc """
  The current target name as an atom. Defaults to `:dev` when nothing
  is configured (i.e., local development without `GBRAIN_TARGET`).
  """
  @spec current() :: atom()
  def current do
    case Application.get_env(:gbrain, :target) do
      nil -> :dev
      atom when is_atom(atom) -> atom
      str when is_binary(str) -> String.to_atom(str)
    end
  end

  @doc """
  The active gates for the current target, in declared order.
  Returns `[]` when no gates are active.
  """
  @spec gates() :: [atom()]
  def gates do
    Application.get_env(:gbrain, :gates, [])
  end

  @doc """
  Whether a specific gate is active right now. The most common way
  for app code to ask "should I be enforcing the X gate?"
  """
  @spec gate?(atom()) :: boolean()
  def gate?(name) when is_atom(name), do: name in gates()
end
