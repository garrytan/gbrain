defmodule GBrain.Fleet.Drift do
  @moduledoc """
  Drift detection between what a brain is **entitled to** (the
  entitlement row) and what it's **actually running with** (the
  machine row). Two surfaces:

    * `compare/2` + `describe/2` — single-field string comparison,
      historically used for the image-pin check at fleet-upgrade time.
    * `scan_runtime_config/0` — walk every harness and report
      entitlement-vs-machine divergence across all runtime fields
      (docker_image, fly_size, memory_mb, volume_gb).

  See `docs/plans/decouple-brain-config-from-plans.md` for the design
  context. Observe-only — this module reports drift; nothing here
  acts on it.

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

  import Ecto.Query

  alias GBrain.Harnesses.Harness
  alias GBrain.Harnesses.Entitlement
  alias GBrain.Machines.Machine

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

  @doc """
  Walk every harness with both an entitlement and a machine and
  return per-harness drift reports for any field where the
  entitlement and the machine row disagree. Returns only harnesses
  that have at least one `:drifted` field — aligned + unknown cases
  are filtered out so the operator surface stays signal-heavy.

  Output shape:

      [
        %{
          harness: %{id: 47, name: "Brad's agent"},
          org: %{id: 1, name: "Overton"},
          drifts: [
            %{field: :memory_mb, expected: 8192, actual: 4096, status: :drifted},
            %{field: :docker_image, expected: "...:v1", actual: "...:v0", status: :drifted}
          ]
        }
      ]

  Pure DB read; no Fly/Docker API calls. The cache pattern is the
  whole reason this is one SQL pull instead of N round-trips.
  """
  @spec scan_runtime_config() :: [map()]
  def scan_runtime_config do
    Harness
    |> join(:inner, [h], e in Entitlement, on: e.harness_id == h.id)
    |> join(:left, [h, _e], m in Machine, on: m.id == h.machine_id)
    |> join(:left, [h, _e, _m], o in assoc(h, :org))
    |> where([_h, _e, m], not is_nil(m.id))
    |> select([h, e, m, o], %{harness: h, entitlement: e, machine: m, org: o})
    |> GBrain.Repo.all()
    |> Enum.map(&drift_report/1)
    |> Enum.reject(fn report -> report.drifts == [] end)
  end

  defp drift_report(%{harness: h, entitlement: e, machine: m, org: o}) do
    drifts =
      [
        compare_field(:docker_image, e.docker_image, m.image_ref),
        compare_field(:fly_size, e.fly_size, m.fly_size),
        compare_field(:memory_mb, e.memory_mb, m.memory_mb),
        compare_field(:volume_gb, e.volume_gb, m.volume_gb)
      ]
      |> Enum.filter(&(&1.status == :drifted))

    %{
      harness: %{id: h.id, name: h.name},
      org: o && %{id: o.id, name: o.name},
      drifts: drifts
    }
  end

  defp compare_field(field, expected, actual) do
    status =
      cond do
        is_nil(expected) or is_nil(actual) -> :unknown
        expected == actual -> :aligned
        true -> :drifted
      end

    %{field: field, expected: expected, actual: actual, status: status}
  end
end
