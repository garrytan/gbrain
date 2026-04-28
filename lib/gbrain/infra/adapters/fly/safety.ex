defmodule GBrain.Infra.Adapters.Fly.Safety do
  @moduledoc """
  The single point of truth for naming and validating per-tenant
  Fly app names. Every URL the Fly adapter constructs must route
  through here.

  Four independent layers protect the control plane:

    1. **Construction is structural.** App names are computed from
       `(target, brain.id)` — never from a raw string a caller hands in.
       The adapter only takes `Brain` structs.
    2. **Allowlist regex.** Every constructed name is matched against
       `~r/^gbrain-tenant-(staging|production)-\\d+$/`. Anything that
       doesn't match raises before any HTTP call goes out.
    3. **Hardcoded blocklist.** Even if a malformed value somehow passed
       the regex, a list of known control-plane apps is rejected
       outright.
    4. **Pre-flight verification.** Before any destructive operation
       (`apps destroy`, `machines delete`, `volumes delete`), the caller
       can pass the live response from a `GET` against the resource
       through `assert_belongs_to_brain!/2` to confirm the resource
       Fly thinks it's about to delete really is one of ours.

  A bug that wants to delete the mothership has to defeat all four.
  """

  @app_prefix "gbrain-tenant-"
  @valid_targets ~w(staging production)
  @valid_app_re ~r/^gbrain-tenant-(staging|production)-\d+$/
  @control_plane_apps ~w(gbrain gbrain-staging gbrain-production gbrain-staging-runtime)

  @doc """
  The Fly app name for a brain (by id). Validated on the way out —
  a caller can never receive a malformed name from this function.

  Takes a brain_id integer (rather than a `%Brain{}` struct) so that
  this module can live under `GBrain.Infra.*` without crossing the
  boundary into the context layer.
  """
  @spec tenant_app_name!(integer()) :: String.t()
  def tenant_app_name!(brain_id) when is_integer(brain_id) and brain_id > 0 do
    target = current_target!()
    name = "#{@app_prefix}#{target}-#{brain_id}"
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
  Validate an app name against the allowlist regex AND blocklist.
  Raises immediately if either check fails. Returns the name on
  success so it can be inlined: `name = assert_safe!(name)`.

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
        name
    end
  end

  def assert_safe!(other) do
    raise "REFUSING Fly API call: app name must be a binary, got #{inspect(other)}"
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
  @spec assert_belongs_to_brain!(map(), integer()) :: :ok
  def assert_belongs_to_brain!(resource, brain_id) when is_integer(brain_id) do
    expected = tenant_app_name!(brain_id)
    actual = resource["app_name"] || resource["name"]

    if actual == expected do
      :ok
    else
      raise """
      REFUSING destructive Fly API call: resource is in app
      #{inspect(actual)}, expected #{inspect(expected)} for brain
      id=#{brain_id}. Aborting before the API call goes out.
      """
    end
  end

  @doc """
  Lower-level prefix check used by janitor jobs that walk the org's
  full app list looking for orphans. Doesn't require a Brain struct.
  """
  @spec is_tenant_app?(String.t()) :: boolean()
  def is_tenant_app?(name) when is_binary(name) do
    Regex.match?(@valid_app_re, name) and name not in @control_plane_apps
  end

  def is_tenant_app?(_), do: false
end
