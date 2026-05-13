defmodule GBrain.Infra.Adapters.Fly.Safety do
  @moduledoc """
  The single point of truth for naming and validating the Fly app +
  machine names this mothership operates on. Every URL the Fly
  adapter constructs must route through here.

  Five independent layers protect the control plane and other
  targets' tenants:

    1. **Construction is structural.** The app name is computed from
       `(target,)` — never from a raw string a caller hands in. The
       machine name is computed from `(machine_id,)`, where
       `machine_id` is the unified `machines.id` integer.
    2. **Allowlist regex.** Every constructed name is matched against
       its expected pattern (one for app, one for machine). Anything
       that doesn't match raises before any HTTP call goes out.
    3. **Hardcoded blocklist.** Even if a malformed value somehow
       passed the regex, a list of known control-plane apps is
       rejected outright.
    4. **Cross-target rejection.** A staging mothership refuses to
       act on `gbrain-machines-production` and vice versa. The embedded
       target must equal the running process's `:gbrain, :target`
       config.
    5. **Pre-flight verification.** Before any destructive operation
       (`machines delete`, `volumes delete`), the caller passes the
       live response from a `GET` against the resource through
       `assert_belongs_to_machine!/2` to confirm the resource Fly
       thinks it's about to delete really matches the expected name.

  A bug that wants to delete the mothership — or a peer target's
  resources — has to defeat all five.
  """

  @app_prefix "gbrain-machines-"
  @machine_prefix "gbrain-machine-"
  @valid_targets ~w(staging production)
  # Two valid app shapes:
  #   1. Shared-app (current, all new provisions):
  #      `gbrain-machines-<target>`
  #   2. Legacy per-tenant-app (rows pre-dating the shared-app pivot):
  #      `gbrain-tenant-<target>-<id>` — staging still has a handful.
  # The cross-target check (defense layer 4) reads the embedded target
  # from capture group 1 in both forms, so we never let a staging
  # mothership reach a production tenant regardless of which shape.
  @valid_app_re ~r/^(?:gbrain-machines-(staging|production)|gbrain-tenant-(staging|production)-\d+)$/
  @valid_machine_re ~r/^gbrain-machine-\d+$/
  @control_plane_apps ~w(gbrain gbrain-staging gbrain-production gbrain-staging-runtime gbrain-production-runtime)

  @doc """
  The Fly app name for the running target. One shared app per target
  holds every tenant machine. Validated on the way out — a caller can
  never receive a malformed name from this function.
  """
  @spec app_name!() :: String.t()
  def app_name! do
    target = current_target!()
    name = "#{@app_prefix}#{target}"
    assert_safe_app!(name)
    name
  end

  @doc """
  The Fly machine name for a given `machine_id` (the unified
  `GBrain.Machines.Machine` row's primary key).
  """
  @spec machine_name!(integer()) :: String.t()
  def machine_name!(machine_id) when is_integer(machine_id) and machine_id > 0 do
    name = "#{@machine_prefix}#{machine_id}"
    assert_safe_machine_name!(name)
    name
  end

  @doc """
  Read the configured target. Raises if missing or unknown — never
  guesses, never falls back.
  """
  @spec current_target!() :: String.t()
  def current_target! do
    case Application.get_env(:gbrain, :target) do
      target when target in @valid_targets ->
        target

      nil ->
        raise """
        Fly adapter: :gbrain, :target is not configured.
        Set GBRAIN_TARGET=staging|production in the runtime env.
        """

      other ->
        raise "Fly adapter: invalid target #{inspect(other)}; must be one of #{inspect(@valid_targets)}"
    end
  end

  @doc """
  Validate an app name against the allowlist regex, the blocklist,
  AND the running process's target. Raises immediately if any check
  fails. Returns the name on success so it can be inlined:
  `name = assert_safe!(name)`.

  This is the single function every URL builder funnels through.
  """
  @spec assert_safe!(String.t()) :: String.t()
  def assert_safe!(name) when is_binary(name), do: assert_safe_app!(name)

  def assert_safe!(other) do
    raise "REFUSING Fly API call: app name must be a binary, got #{inspect(other)}"
  end

  @spec assert_safe_app!(String.t()) :: String.t()
  def assert_safe_app!(name) when is_binary(name) do
    cond do
      name in @control_plane_apps ->
        raise """
        REFUSING Fly API call against #{name} — control-plane app.
        The Fly adapter must never operate on the mothership. This
        is a hardcoded blocklist; if you genuinely need to touch
        a control-plane app, do it via flyctl, not through the
        adapter.
        """

      not Regex.match?(@valid_app_re, name) ->
        raise """
        REFUSING Fly API call: app name #{inspect(name)} did not
        match the shared-app pattern #{inspect(Regex.source(@valid_app_re))}.
        The adapter only operates on the gbrain-machines-<target> app.
        """

      true ->
        assert_target_matches_app!(name)
        name
    end
  end

  def assert_safe_app!(other) do
    raise "REFUSING Fly API call: app name must be a binary, got #{inspect(other)}"
  end

  @spec assert_safe_machine_name!(String.t()) :: String.t()
  def assert_safe_machine_name!(name) when is_binary(name) do
    if Regex.match?(@valid_machine_re, name) do
      name
    else
      raise """
      REFUSING Fly API call: machine name #{inspect(name)} did not
      match the pattern #{inspect(Regex.source(@valid_machine_re))}.
      Names are constructed from the unified machines.id integer.
      """
    end
  end

  def assert_safe_machine_name!(other) do
    raise "REFUSING Fly API call: machine name must be a binary, got #{inspect(other)}"
  end

  # Defense layer 4: even though the regex accepts both staging and
  # production app names, a running process is bound to exactly one
  # target. A staging mothership has no business issuing API calls
  # against the production app and vice versa.
  #
  # The regex has two alternations (shared-app + legacy per-tenant)
  # with the target in capture group 1 or 2. Take whichever non-empty
  # group matched.
  defp assert_target_matches_app!(name) do
    expected = current_target!()

    case Regex.run(@valid_app_re, name) do
      [_ | groups] ->
        case Enum.find(groups, &(&1 != "")) do
          ^expected ->
            :ok

          embedded when is_binary(embedded) ->
            raise """
            REFUSING Fly API call: app name #{inspect(name)} embeds target
            #{inspect(embedded)} but this process is configured for target
            #{inspect(expected)}. A target's mothership only operates on
            its own resources.
            """

          _ ->
            raise "REFUSING Fly API call: could not extract target from #{inspect(name)}."
        end

      _ ->
        raise "REFUSING Fly API call: could not extract target from #{inspect(name)}."
    end
  end

  @doc """
  After a `GET` against a Fly resource (machine, volume), assert that
  the machine name Fly returned really matches the machine_id we were
  told to operate on. Used as a pre-flight before destructive ops so
  even a corrupted DB row pointing at the wrong machine_id can't
  cause us to delete the wrong thing.

  `resource` is the JSON-decoded Fly API response, expected to carry
  a `"name"` field (Fly machines surface it under that key).
  """
  @spec assert_belongs_to_machine!(map(), integer()) :: :ok
  def assert_belongs_to_machine!(resource, machine_id) when is_integer(machine_id) do
    expected = machine_name!(machine_id)
    actual = resource["name"]

    cond do
      not is_binary(actual) ->
        raise """
        REFUSING destructive Fly API call: GET response did not
        carry a string `name`. Got #{inspect(actual)}.
        Failing closed — never delete a resource we can't identify.
        """

      actual != expected ->
        raise """
        REFUSING destructive Fly API call: resource is #{inspect(actual)},
        expected #{inspect(expected)} for machine_id=#{machine_id}.
        Aborting before the API call goes out.
        """

      true ->
        _ = assert_safe_machine_name!(actual)
        :ok
    end
  end

  @doc """
  True only when `name` is THE shared app for the running target.
  Used by janitor jobs walking the org's full app list.
  """
  @spec is_shared_app?(String.t()) :: boolean()
  def is_shared_app?(name) when is_binary(name) do
    expected = current_target!()
    name == "#{@app_prefix}#{expected}"
  end

  def is_shared_app?(_), do: false
end
