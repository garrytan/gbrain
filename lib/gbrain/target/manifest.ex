defmodule GBrain.Target.Manifest do
  @moduledoc """
  Loads the per-target manifest that lists active gates and any
  per-gate parameters.

  Each deploy target has an optional manifest at
  `targets/<target>/manifest.exs` with shape:

      %{
        gates: [:waitlist],
        waitlist_auto_approve: [
          "*@overton.xyz",
          "foo@hotmail.co.uk"
        ]
      }

  Gates are runtime behaviors (Plugs) that filter or shape requests
  — see `GBrainWeb.Plugs.Gates`. Adjacent keys carry per-gate config
  (e.g. `waitlist_auto_approve`) so a single file fully describes
  the deployment posture for that target. PRs that change a target's
  posture are one-line manifest diffs.

  Override the gate list locally via
  `GBRAIN_GATES=waitlist mix gbrain.server` — useful for testing a
  gate's behavior on dev without touching a target file.
  """

  # Atoms that may appear in a manifest's gates list. Update when a
  # new gate ships; pair with a clause in
  # `GBrainWeb.Plugs.Gates.gate_module/1`. A test asserts the two
  # stay in sync.
  @known_gates [:waitlist, :closed, :maintenance]

  # Top-level keys accepted in a manifest. Anything else fails
  # validation at boot to catch typos.
  @allowed_keys [:gates, :waitlist_auto_approve, :runtime_image_overrides]

  @doc "Atoms that count as registered gates for this build."
  @spec known_gates() :: [atom()]
  def known_gates, do: @known_gates

  @doc """
  Resolve the full target config map. Defaults missing keys:

    * `:gates` → `[]`
    * `:waitlist_auto_approve` → `[]`

  Order of precedence for the gate list:

    1. `GBRAIN_GATES` env var (comma-separated atoms; empty string =
       `[]`). Wins regardless of target — meant for local overrides.
       Does NOT affect other manifest keys (auto-approve etc.).
    2. `targets/<target>/manifest.exs` if the file exists.
    3. Empty.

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
  @spec load!(String.t() | atom() | nil, keyword()) ::
          %{gates: [atom()], waitlist_auto_approve: [String.t()]}
  def load!(target, opts \\ []) do
    known = Keyword.get(opts, :known_gates, known_gates())
    file = from_file(target, opts)

    gates =
      case env_override(opts) do
        {:ok, atoms} -> atoms
        :no_override -> Map.get(file, :gates, [])
      end
      |> validate_gates!(known)

    auto_approve =
      file
      |> Map.get(:waitlist_auto_approve, [])
      |> validate_auto_approve!()

    overrides =
      file
      |> Map.get(:runtime_image_overrides, %{})
      |> validate_runtime_image_overrides!()

    %{
      gates: gates,
      waitlist_auto_approve: auto_approve,
      runtime_image_overrides: overrides
    }
  end

  defp validate_runtime_image_overrides!(value) when not is_map(value) do
    raise """
    Invalid manifest: `:runtime_image_overrides` must be a map of
    "from-image-url" => "to-image-url" strings. Got: #{inspect(value)}
    """
  end

  defp validate_runtime_image_overrides!(map) do
    Enum.each(map, fn
      {k, v} when is_binary(k) and is_binary(v) ->
        :ok

      bad ->
        raise """
        Invalid runtime_image_overrides entry: every key and value must
        be a string image URL. Got: #{inspect(bad)}
        """
    end)

    map
  end

  # ── resolution ────────────────────────────────────────────────────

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

  defp from_file(nil, _opts), do: %{}

  defp from_file(target, opts) when is_atom(target),
    do: from_file(Atom.to_string(target), opts)

  defp from_file(target, opts) when is_binary(target) do
    base = Keyword.get(opts, :base_dir) || default_base_dir()
    path = Path.join([base, target, "manifest.exs"])

    if File.exists?(path) do
      parse_file!(path)
    else
      %{}
    end
  end

  # Mirror `GBrain.Credentials.root/0`: in a release the BEAM's CWD
  # is `/app/bin` (where bin/server runs from), not the release root,
  # so a bare relative "targets" misses the manifest entirely. Elixir
  # releases set RELEASE_ROOT to the actual root (`/app`); fall back
  # to cwd in dev/test where it isn't set.
  defp default_base_dir do
    case System.get_env("RELEASE_ROOT") do
      nil -> "targets"
      root -> Path.join(root, "targets")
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

    cond do
      not is_map(term) ->
        raise """
        Invalid target manifest at #{path}: top-level must be a map.
        Got: #{inspect(term)}
        """

      true ->
        validate_keys!(term, path)
        term
    end
  end

  defp validate_keys!(map, path) do
    unknown = Map.keys(map) -- @allowed_keys

    if unknown != [] do
      raise """
      Unknown key(s) in target manifest at #{path}: #{inspect(unknown)}.
      Allowed keys: #{inspect(@allowed_keys)}.
      """
    end
  end

  # ── validation ────────────────────────────────────────────────────

  defp validate_gates!(gates, _known) when not is_list(gates) do
    raise """
    Invalid manifest: `:gates` must be a list. Got: #{inspect(gates)}
    """
  end

  defp validate_gates!(gates, known) do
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

  defp validate_auto_approve!(patterns) when not is_list(patterns) do
    raise """
    Invalid manifest: `:waitlist_auto_approve` must be a list of strings.
    Got: #{inspect(patterns)}
    """
  end

  defp validate_auto_approve!(patterns) do
    non_strings = Enum.reject(patterns, &is_binary/1)

    if non_strings != [] do
      raise """
      Invalid manifest: `:waitlist_auto_approve` entries must be strings.
      Got: #{inspect(non_strings)}
      """
    end

    patterns
  end
end
