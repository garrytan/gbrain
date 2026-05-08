defmodule GBrain.Infra.Adapters.Fly.Safety do
  @moduledoc """
  The single point of truth for naming and validating per-tenant
  Fly app names. Every URL the Fly adapter constructs must route
  through here.

  Five independent layers protect the control plane and other
  targets' tenants:

    1. **Construction is structural.** App names are computed from
       `(target, harness.id)` — never from a raw string a caller hands in.
       The adapter only takes integer brain ids.
    2. **Allowlist regex.** Every constructed name is matched against
       `~r/^gbrain-tenant-(staging|production)-\\d+$/`. Anything that
       doesn't match raises before any HTTP call goes out.
    3. **Hardcoded blocklist.** Even if a malformed value somehow passed
       the regex, a list of known control-plane apps is rejected
       outright.
    4. **Cross-target rejection.** A staging mothership refuses to act
       on `gbrain-tenant-production-*` and vice versa, even though both
       match the regex. The embedded target must equal the running
       process's `:gbrain, :target` config. Stops a corrupted DB row or
       wrong-target opt from triggering destructive ops in the wrong
       environment.
    5. **Pre-flight verification.** Before any destructive operation
       (`apps destroy`, `machines delete`, `volumes delete`), the caller
       passes the live response from a `GET` against the resource
       through `assert_belongs_to_harness!/2` to confirm the resource
       Fly thinks it's about to delete really is one of ours.

  A bug that wants to delete the mothership — or a peer target's
  tenants — has to defeat all five.
  """

  @app_prefix "gbrain-tenant-"
  @valid_targets ~w(staging production)
  @valid_app_re ~r/^gbrain-tenant-(staging|production)-\d+$/
  @app_target_re ~r/^gbrain-tenant-(staging|production)-\d+$/
  @control_plane_apps ~w(gbrain gbrain-staging gbrain-production gbrain-staging-runtime gbrain-production-runtime)

  @doc """
  The Fly app name for a brain (by id). Validated on the way out —
  a caller can never receive a malformed name from this function.

  Takes a harness_id integer (rather than a `%Harness{}` struct) so that
  this module can live under `GBrain.Infra.*` without crossing the
  boundary into the context layer.
  """
  @spec tenant_app_name!(integer()) :: String.t()
  def tenant_app_name!(harness_id) when is_integer(harness_id) and harness_id > 0 do
    target = current_target!()
    name = "#{@app_prefix}#{target}-#{harness_id}"
    assert_safe!(name)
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
  def assert_safe!(name) when is_binary(name) do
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
        match the tenant pattern #{inspect(Regex.source(@valid_app_re))}.
        The adapter only operates on apps it created.
        """

      true ->
        assert_target_matches!(name)
        name
    end
  end

  def assert_safe!(other) do
    raise "REFUSING Fly API call: app name must be a binary, got #{inspect(other)}"
  end

  # Defense layer 4: even though the regex accepts both staging and
  # production tenants, a running process is bound to exactly one
  # target. A staging mothership has no business issuing API calls
  # against production tenants and vice versa.
  defp assert_target_matches!(name) do
    expected = current_target!()

    case Regex.run(@app_target_re, name) do
      [_, ^expected] ->
        :ok

      [_, embedded] ->
        raise """
        REFUSING Fly API call: app name #{inspect(name)} embeds target
        #{inspect(embedded)} but this process is configured for target
        #{inspect(expected)}. A target's mothership only operates on
        its own tenants.
        """

      _ ->
        # Belt-and-suspenders — already covered by the regex check
        # above, but if someone moves checks around this still raises.
        raise "REFUSING Fly API call: could not extract target from #{inspect(name)}."
    end
  end

  @doc """
  After a `GET` against a Fly resource (machine, volume, app), assert
  that the resource Fly returned really belongs to the brain we were
  told to operate on. Used as a pre-flight before destructive ops so
  even a corrupted DB row pointing at the wrong machine_id can't
  cause us to delete the wrong thing.

  `resource` is the JSON-decoded Fly API response, expected to carry
  an `"app_name"` (or `"name"` for app-level GET) field.
  """
  @spec assert_belongs_to_harness!(map(), integer()) :: :ok
  def assert_belongs_to_harness!(resource, harness_id) when is_integer(harness_id) do
    expected = tenant_app_name!(harness_id)
    actual = resource["app_name"] || resource["name"]

    cond do
      not is_binary(actual) ->
        raise """
        REFUSING destructive Fly API call: GET response did not
        carry a string `app_name` or `name`. Got #{inspect(actual)}.
        Failing closed — never delete a resource we can't identify.
        """

      actual != expected ->
        raise """
        REFUSING destructive Fly API call: resource is in app
        #{inspect(actual)}, expected #{inspect(expected)} for brain
        id=#{harness_id}. Aborting before the API call goes out.
        """

      true ->
        # Defense in depth: even when names match, the actual name
        # has to clear `assert_safe!` (allowlist + blocklist + target
        # match). If our `expected` got constructed but Fly somehow
        # returned a control-plane name that equals it, we still
        # refuse.
        _ = assert_safe!(actual)
        :ok
    end
  end

  @doc """
  Lower-level check used by janitor jobs that walk the org's full
  app list looking for orphans owned by THIS target. Returns `true`
  only for tenant apps belonging to the running process's target —
  a staging janitor will not return `true` for a production tenant
  app even though both share the org.

  Doesn't require a Brain struct, but does require `:gbrain, :target`
  to be configured (raises otherwise).
  """
  @spec is_tenant_app?(String.t()) :: boolean()
  def is_tenant_app?(name) when is_binary(name) do
    expected = current_target!()

    name not in @control_plane_apps and
      match?([_, ^expected], Regex.run(@app_target_re, name))
  end

  def is_tenant_app?(_), do: false
end
