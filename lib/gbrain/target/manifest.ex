defmodule GBrain.Target.Manifest do
  @moduledoc """
  Loads the per-target manifest that lists active gates.

  Each deploy target has an optional manifest at
  `targets/<target>/manifest.exs` with shape:

      %{gates: [:waitlist]}

  Gates are runtime behaviors (Plugs) that filter or shape requests.
  See `GBrainWeb.Plugs.Gates`. The list may be empty (no gates active);
  every target runs through the same plug pipeline regardless of mode.

  Override locally via `GBRAIN_GATES=waitlist mix gbrain.server` —
  the env var takes precedence over any on-disk manifest, regardless
  of target. Useful for testing a gate's behavior on dev without
  touching a target file.
  """

  # Atoms that may appear in a manifest's gates list. Update when a
  # new gate ships; pair with a clause in
  # `GBrainWeb.Plugs.Gates.gate_module/1`. A test asserts the two
  # stay in sync.
  @known_gates [:waitlist]

  @doc "Atoms that count as registered gates for this build."
  @spec known_gates() :: [atom()]
  def known_gates, do: @known_gates

  @doc """
  Resolve the active gates for a target.

  Order of precedence:

    1. `GBRAIN_GATES` env var (comma-separated atoms; empty string =
       `[]`). Wins regardless of target — meant for local overrides.
    2. `targets/<target>/manifest.exs` if the file exists.
    3. `[]` (no gates).

  Raises if any gate isn't in `known_gates/0`, if the manifest's
  shape is wrong, or if the file fails to load.

  ## Options (mostly for tests)

    * `:known_gates` — list of allowed atoms (defaults to
      `known_gates/0`).
    * `:base_dir` — directory under which to look for `<target>/manifest.exs`
      (defaults to `"targets"`).
    * `:env_fetcher` — 1-arity function used to read env vars
      (defaults to `&System.get_env/1`).
  """
  @spec load!(String.t() | atom() | nil, keyword()) :: [atom()]
  def load!(target, opts \\ []) do
    known = Keyword.get(opts, :known_gates, known_gates())

    target
    |> resolve_gates(opts)
    |> validate!(known)
  end

  # ── resolution ────────────────────────────────────────────────────

  defp resolve_gates(target, opts) do
    case env_override(opts) do
      {:ok, atoms} -> atoms
      :no_override -> from_file(target, opts)
    end
  end

  defp env_override(opts) do
    fetch = Keyword.get(opts, :env_fetcher, &System.get_env/1)

    case fetch.("GBRAIN_GATES") do
      nil -> :no_override
      "" -> {:ok, []}
      csv when is_binary(csv) -> {:ok, parse_csv(csv)}
    end
  end

  defp parse_csv(csv) do
    csv
    |> String.split(",", trim: true)
    |> Enum.map(&String.trim/1)
    |> Enum.reject(&(&1 == ""))
    |> Enum.map(&String.to_atom/1)
  end

  defp from_file(nil, _opts), do: []

  defp from_file(target, opts) when is_atom(target),
    do: from_file(Atom.to_string(target), opts)

  defp from_file(target, opts) when is_binary(target) do
    base = Keyword.get(opts, :base_dir, "targets")
    path = Path.join([base, target, "manifest.exs"])

    if File.exists?(path) do
      parse_file!(path)
    else
      []
    end
  end

  defp parse_file!(path) do
    {term, _binding} =
      try do
        Code.eval_file(path)
      rescue
        e ->
          reraise RuntimeError.exception("""
                  Failed to load target manifest at #{path}:
                    #{Exception.message(e)}
                  """),
                  __STACKTRACE__
      end

    case term do
      %{gates: gates} when is_list(gates) ->
        gates

      %{} ->
        raise """
        Invalid target manifest at #{path}: missing or malformed `:gates` key.
        Expected shape: %{gates: [:atom1, :atom2]}
        Got: #{inspect(term)}
        """

      _ ->
        raise """
        Invalid target manifest at #{path}: top-level must be a map.
        Got: #{inspect(term)}
        """
    end
  end

  # ── validation ────────────────────────────────────────────────────

  defp validate!(gates, known) do
    non_atoms = Enum.reject(gates, &is_atom/1)

    if non_atoms != [] do
      raise """
      Invalid manifest gates: every gate entry must be an atom.
      Got: #{inspect(non_atoms)}
      """
    end

    unknown = gates -- known

    if unknown != [] do
      raise """
      Unknown gate(s) in manifest: #{inspect(unknown)}.
      Known gates: #{inspect(known)}.

      If you typo'd a name, fix the manifest. If you're shipping a new
      gate, also add it to `GBrain.Target.Manifest.@known_gates` and to
      `GBrainWeb.Plugs.Gates.gate_module/1`.
      """
    end

    gates
  end
end
