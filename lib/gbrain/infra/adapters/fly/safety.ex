defmodule GBrain.Infra.Adapters.Fly.Safety do
  @moduledoc """
  The single point of truth for naming and validating the Fly app +
  machine names this mothership operates on. Every URL the Fly
  adapter constructs must route through here.

  Five independent layers protect the control plane and other
  targets' tenants:

    1. **Construction is structural.** App + machine names are computed
       from `machine_id` (the unified `machines.id` integer) — never
       from a raw string a caller hands in. One Fly app per machine.
    2. **Allowlist regex.** Every constructed name is matched against
       its expected pattern (one for app, one for machine). Anything
       that doesn't match raises before any HTTP call goes out.
    3. **Hardcoded blocklist.** A list of known control-plane apps is
       rejected outright even if a malformed value somehow passed the
       regex.
    4. **Org scoping.** Fly's org membership is what stops a staging
       mothership from reaching a production tenant — staging and
       production live in separate Fly orgs and use separate API
       tokens. We assert the org on app create.
    5. **Pre-flight verification.** Before any destructive operation
       (`machines delete`, `volumes delete`), the caller passes the
       live response from a `GET` against the resource through
       `assert_belongs_to_machine!/2` to confirm the resource Fly
       thinks it's about to delete really matches the expected name.
  """

  @app_prefix "gbrain-app-"
  @machine_prefix "gbrain-machine-"
  @valid_app_re ~r/^gbrain-app-\d+$/
  @valid_machine_re ~r/^gbrain-machine-\d+$/
  @control_plane_apps ~w(gbrain gbrain-staging gbrain-production gbrain-staging-runtime gbrain-production-runtime)

  @doc """
  The Fly app name for a given `machine_id` (the unified
  `GBrain.Machines.Machine` row's primary key). One Fly app per
  machine; the app's only purpose is to scope the machine + volume
  and provide its own flycast IP.
  """
  @spec app_name!(integer()) :: String.t()
  def app_name!(machine_id) when is_integer(machine_id) and machine_id > 0 do
    name = "#{@app_prefix}#{machine_id}"
    assert_safe_app!(name)
    name
  end

  @doc """
  Extract `machine_id` from a `gbrain-app-<id>` string. Raises if the
  name doesn't match the expected shape — fail-closed.
  """
  @spec machine_id_from_app!(String.t()) :: integer()
  def machine_id_from_app!(name) when is_binary(name) do
    case Regex.run(~r/^gbrain-app-(\d+)$/, name) do
      [_, id] -> String.to_integer(id)
      _ -> raise "REFUSING: app name #{inspect(name)} does not embed a machine_id"
    end
  end

  @doc """
  The Fly machine name for a given `machine_id`.
  """
  @spec machine_name!(integer()) :: String.t()
  def machine_name!(machine_id) when is_integer(machine_id) and machine_id > 0 do
    name = "#{@machine_prefix}#{machine_id}"
    assert_safe_machine_name!(name)
    name
  end

  @doc """
  Validate an app name against the allowlist regex and the blocklist.
  Raises immediately if any check fails. Returns the name on success
  so it can be inlined: `name = assert_safe!(name)`.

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
        match the per-tenant-app pattern #{inspect(Regex.source(@valid_app_re))}.
        """

      true ->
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
end
