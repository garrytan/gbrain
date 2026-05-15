defmodule GBrain.Fleet.Drift do
  @moduledoc """
  Image-pin drift detection: does the runtime image *running* on a
  machine match the image *pinned* by its plan?

  Phase 3 of the fleet manager. Observe-only: this module reports
  drift; it doesn't act on it. Phase 4 (rolling upgrades) is what
  closes the loop — wave-based reconciliation reads from here.

  ## What "aligned" means

  Image refs come in three common shapes:

    1. `registry.fly.io/gbrain-runtime-openclaw:f91a320` — tag-pinned
    2. `registry.fly.io/gbrain-runtime-openclaw:latest` — tag-floating
    3. `registry.fly.io/gbrain-runtime-openclaw@sha256:abcd…` — digest-pinned

  For phase 3 we compare exact strings (after a `String.trim/1`).
  False positives on the digest-vs-tag case are acceptable — the
  operator looks at the row and decides whether to act. Resolving
  tags to digests requires a registry round-trip per probe, which
  isn't worth the latency at this layer; phase 4 can re-check at
  reconcile time when we already need to talk to the registry.

  ## Inputs we accept

  Empty / nil inputs return `:unknown` — never `:drifted`. A machine
  we haven't inspected yet, or a plan whose image isn't loaded, is
  not a drift signal; it's missing data. Drift requires evidence of
  divergence.
  """

  @type compare_result :: :aligned | :drifted | :unknown

  @doc """
  Compare a running image reference against the expected one.

  Returns:
    * `:aligned` — both present and identical after trim
    * `:drifted` — both present and not equal
    * `:unknown` — either side missing / blank
  """
  @spec compare(String.t() | nil, String.t() | nil) :: compare_result()
  def compare(running, expected) do
    case {normalize(running), normalize(expected)} do
      {nil, _} -> :unknown
      {_, nil} -> :unknown
      {a, b} when a == b -> :aligned
      {_, _} -> :drifted
    end
  end

  @doc """
  Convenience: returns just the drift status + a detail map suitable
  for surfacing in the admin UI. The detail map carries the two
  strings even when aligned, so the UI can render "running f91a320"
  alongside the green badge.
  """
  @spec describe(String.t() | nil, String.t() | nil) ::
          {compare_result(), %{running: String.t() | nil, expected: String.t() | nil}}
  def describe(running, expected) do
    {compare(running, expected), %{running: normalize(running), expected: normalize(expected)}}
  end

  defp normalize(nil), do: nil

  defp normalize(s) when is_binary(s) do
    case String.trim(s) do
      "" -> nil
      trimmed -> trimmed
    end
  end

  defp normalize(_), do: nil
end
