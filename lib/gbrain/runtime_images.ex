defmodule GBrain.RuntimeImages do
  @moduledoc """
  Build and publish the per-agent Docker images that brains run on.

  Each runtime is a folder under `docker/runtimes/<id>/` with a
  `Dockerfile` plus any sibling files it `COPY`s in (entrypoint
  scripts, supervisord config, vendored plugins). The folder name is
  the runtime id and feeds the registry path:
  `registry.fly.io/gbrain-runtime-<id>`.

  Why this is an Elixir module rather than a shell script:

    * The dev `mix gbrain.runtime.build` workflow, the CI publish
      pipeline, and any future in-app trigger all share one path —
      so they can't drift.
    * Tests stub out the docker shell-out via an injectable runner
      (`:runner` opt) and can verify the exact arg vector we'd hand
      to `docker` without needing docker installed.
    * The user's standing rule against untested shell glue
      (`/Users/bradgessler/.claude/projects/.../memory/MEMORY.md`-adjacent):
      anything that builds or ships images is code with tests, not a
      script.

  ## Tag scheme

  Two co-existing tag patterns:

    * **Agent-namespaced** (`gbrain-runtime-<id>:<tag>`) — the
      durable scheme. What the registry path uses, what
      plan frontmatter pins (`docker.image`).
    * **Legacy single-agent** (`gbrain-runtime:dev`) — only added by
      `build/2` for backward compat with `GBrain.Infra.Adapters.Docker`,
      which currently hardcodes that tag for dev provisioning. When
      the Docker adapter learns to honor `plan.docker.image` we can
      drop `:legacy_dev_tag?`.

  ## Test injection

  Both `build/2` and `publish/2` accept a `:runner` opt — a 3-arity
  function with the same shape as `System.cmd/3`:
  `(cmd, args, opts) -> {output, exit_status}`. Tests pass a stub
  that records calls and returns `{"", 0}` instead of actually
  shelling out.
  """

  @runtimes_dir "docker/runtimes"
  @registry "registry.fly.io"
  @image_prefix "gbrain-runtime"
  @legacy_local_tag "gbrain-runtime:dev"

  @type runtime :: %{
          id: String.t(),
          path: Path.t(),
          dockerfile: Path.t()
        }

  @doc """
  Discover runtimes by scanning `docker/runtimes/*/Dockerfile`.
  Sorted by id so callers iterating get a stable order.
  """
  @spec list(Path.t()) :: [runtime()]
  def list(root \\ File.cwd!()) do
    [root, @runtimes_dir, "*", "Dockerfile"]
    |> Path.join()
    |> Path.wildcard()
    |> Enum.map(fn dockerfile ->
      path = Path.dirname(dockerfile)

      %{
        id: Path.basename(path),
        path: Path.relative_to(path, root),
        dockerfile: Path.relative_to(dockerfile, root)
      }
    end)
    |> Enum.sort_by(& &1.id)
  end

  @doc """
  Look up a single runtime by id. Raises with the known ids if the
  runtime doesn't exist — saves the caller a typo-roundtrip.
  """
  @spec fetch!(String.t(), Path.t()) :: runtime()
  def fetch!(id, root \\ File.cwd!()) do
    case Enum.find(list(root), &(&1.id == id)) do
      nil ->
        known = list(root) |> Enum.map(& &1.id)
        raise "Unknown runtime #{inspect(id)}; known: #{inspect(known)}"

      runtime ->
        runtime
    end
  end

  @doc """
  The local image name (no tag) for a runtime.
  """
  @spec local_image(runtime() | String.t()) :: String.t()
  def local_image(%{id: id}), do: "#{@image_prefix}-#{id}"
  def local_image(id) when is_binary(id), do: "#{@image_prefix}-#{id}"

  @doc """
  The registry image name (no tag) — what plan frontmatter pins.

  ## Options

    * `:repo_suffix` (string, optional) — appended to the repo name as
      `gbrain-runtime-<id>-<suffix>`. Used by CI to push the same built
      image to a parallel repo (e.g. `-prod`) so production tenants in
      a separate Fly org can pull from their own registry. Default is
      no suffix — produces the canonical staging path.
  """
  @spec registry_image(runtime() | String.t(), keyword()) :: String.t()
  def registry_image(runtime_or_id, opts \\ [])

  def registry_image(%{id: id}, opts), do: registry_image(id, opts)

  def registry_image(id, opts) when is_binary(id) do
    case Keyword.get(opts, :repo_suffix) do
      nil -> "#{@registry}/#{@image_prefix}-#{id}"
      "" -> "#{@registry}/#{@image_prefix}-#{id}"
      suffix when is_binary(suffix) -> "#{@registry}/#{@image_prefix}-#{id}-#{suffix}"
    end
  end

  @doc """
  Build a runtime image locally.

  ## Options

    * `:tags` (list of strings, default `["dev"]`) — local tags
      applied as `gbrain-runtime-<id>:<tag>`.
    * `:registry_tags` (list of strings, default `[]`) — registry
      tags applied as `registry.fly.io/gbrain-runtime-<id>:<tag>`,
      so a follow-on `docker push` finds them.
    * `:repo_suffix` (string, optional) — when set, registry tags use
      the suffixed repo (`gbrain-runtime-<id>-<suffix>`). Lets CI
      build once and tag/push the same image to a parallel repo
      (e.g. `-prod`) for a production-org registry.
    * `:legacy_dev_tag?` (boolean, default `true`) — when `true` and
      `:tags` includes `"dev"`, also tag `gbrain-runtime:dev` so the
      dev `Infra.Adapters.Docker` (which hardcodes that tag) keeps
      working.
    * `:runner` — `System.cmd/3`-shaped fn (default streams output
      to stdio).
    * `:cd` — build context dir (default `File.cwd!/0`).
  """
  @spec build(String.t(), keyword()) :: :ok | {:error, term()}
  def build(id, opts \\ []) do
    cd = opts[:cd] || File.cwd!()
    runtime = fetch!(id, cd)
    tags = Keyword.get(opts, :tags, ["dev"])
    registry_tags = Keyword.get(opts, :registry_tags, [])
    repo_suffix = Keyword.get(opts, :repo_suffix)
    legacy? = Keyword.get(opts, :legacy_dev_tag?, true)
    runner = opts[:runner] || (&default_runner/3)

    platform = opts[:platform]
    registry_repo = registry_image(runtime, repo_suffix: repo_suffix)

    # Cross-platform builds (e.g. linux/amd64 on Apple Silicon) use
    # buildx — the legacy builder fails partway through multi-stage
    # cross-builds with "image was found but does not provide the
    # specified platform" at the first COPY after a RUN, because the
    # intermediate image's manifest list doesn't carry the requested
    # platform tag. `buildx build --load` handles cross-platform
    # correctly *and* loads the result into the local docker store
    # so the subsequent `docker push` can find it.
    {cmd, args} =
      if platform do
        {"docker",
         ["buildx", "build", "--load", "--platform", platform]
         |> append_tags(local_image(runtime), tags)
         |> append_tags(registry_repo, registry_tags)
         |> maybe_append_legacy(legacy? and "dev" in tags)
         |> Kernel.++(["-f", runtime.dockerfile, "."])}
      else
        {"docker",
         ["build"]
         |> append_tags(local_image(runtime), tags)
         |> append_tags(registry_repo, registry_tags)
         |> maybe_append_legacy(legacy? and "dev" in tags)
         |> Kernel.++(["-f", runtime.dockerfile, "."])}
      end

    case runner.(cmd, args, cd: cd, stderr_to_stdout: true) do
      {_, 0} -> :ok
      {_, status} -> {:error, {:docker_build_failed, status}}
    end
  end

  @doc """
  Build and push a runtime image to the Fly container registry.

  Sequence: `docker login` → `docker build` (registry-tagged only,
  no legacy dev tag) → `smoke test` (boots the just-built image and
  verifies its critical ports respond) → `docker push` per tag.

  ## Options

    * `:tags` (required, non-empty list of strings) — pushed as
      `registry.fly.io/gbrain-runtime-<id>:<tag>`.
    * `:fly_token` (string) — Fly API token piped to
      `docker login --password-stdin`. Falls back to the
      `FLY_API_TOKEN` env var.
    * `:skip_smoke?` (boolean, default `false`) — skip the
      post-build smoke test. Emergency escape hatch; the smoke is
      what prevents image-level breaks from reaching tenants.
    * `:smoke_timeout_ms` (integer, default 300_000) — how long to
      wait for the smoke container's gateway to respond. CI on
      native amd64 boots in ~10s so the high default costs nothing
      there; Apple Silicon under QEMU emulation needs ~120-180s
      and was flaking with the older 90s default.
    * `:repo_suffix` (string, optional) — push to
      `gbrain-runtime-<id>-<suffix>` instead of the canonical repo.
      Used by CI to publish the same built image to both the
      staging-org registry (no suffix) and the production-org
      registry (`-prod` suffix) in one workflow run — each call
      uses the matching Fly token. Smoke probes the suffixed image,
      so it must run after the build.
    * `:runner`, `:cd` — same as `build/2`.
  """
  @spec publish(String.t(), keyword()) :: :ok | {:error, term()}
  def publish(id, opts) do
    tags =
      case Keyword.get(opts, :tags) do
        [_ | _] = ts -> ts
        _ -> raise "publish/2 requires :tags as a non-empty list"
      end

    fly_token = require_fly_token!(opts, "publish/2")

    cd = opts[:cd] || File.cwd!()
    runner = opts[:runner] || (&default_runner/3)
    runtime = fetch!(id, cd)
    skip_smoke? = Keyword.get(opts, :skip_smoke?, false)
    smoke_timeout = Keyword.get(opts, :smoke_timeout_ms, 300_000)
    repo_suffix = Keyword.get(opts, :repo_suffix)

    # Force linux/amd64 because Fly Machines run amd64; building on
    # an arm64 host (e.g. Apple Silicon) without this produces an
    # image whose ELF entrypoint can't be exec'd on the target,
    # surfacing as `Exec format error (os error 8)` at boot.
    with :ok <- login(runner, cd, fly_token),
         :ok <-
           build(id,
             tags: [],
             registry_tags: tags,
             legacy_dev_tag?: false,
             platform: "linux/amd64",
             repo_suffix: repo_suffix,
             runner: runner,
             cd: cd
           ),
         :ok <- maybe_smoke(skip_smoke?, runner, cd, runtime, tags, smoke_timeout, repo_suffix),
         :ok <- push_each(runner, cd, runtime, tags, repo_suffix) do
      :ok
    end
  end

  @doc """
  Boot the just-built image in a throwaway container and verify the
  critical ports respond. The publish flow runs this after build and
  before push so a broken image can't reach the registry.

  What "respond" means is runtime-specific. For openclaw: the gateway
  must serve `/healthz` on 18789 *and* the host-side plugin must serve
  `/gbrain/cron` on 18790 (a 401 is fine — it means the plugin loaded
  and authentication is enforced; a refused-connection means the
  plugin didn't load at all, which is the exact failure mode the
  openclaw 2026.5.12 plugin-loader regression caused).

  Idempotent: any container with the same name from a previous run
  is removed first. Always tears down the test container on exit.

  ## Options

    * `:tag` (string, required) — which registry tag to smoke. Caller
      passes the same tag list as `publish/2` and we pick one.
    * `:timeout_ms` (integer, default 90_000) — how long to wait for
      the gateway port to respond before giving up.
    * `:repo_suffix` (string, optional) — smoke the suffixed image
      built by `publish/2` (e.g. `-prod`). Default smokes the
      canonical repo.
    * `:runner`, `:cd` — same as `build/2`.
  """
  @spec smoke(String.t(), keyword()) :: :ok | {:error, term()}
  def smoke(id, opts) do
    tag = Keyword.fetch!(opts, :tag)
    cd = opts[:cd] || File.cwd!()
    runner = opts[:runner] || (&default_runner/3)
    runtime = fetch!(id, cd)
    timeout_ms = Keyword.get(opts, :timeout_ms, 90_000)
    repo_suffix = Keyword.get(opts, :repo_suffix)

    image = "#{registry_image(runtime, repo_suffix: repo_suffix)}:#{tag}"
    container = "gbrain-runtime-smoke-#{runtime.id}-#{System.unique_integer([:positive])}"

    # Pre-cleanup: a previous aborted smoke run could have left a
    # container with this name. `rm -f` is a no-op if it doesn't
    # exist, so this is safe to always run.
    _ = runner.("docker", ["rm", "-f", container], cd: cd, stderr_to_stdout: true)

    try do
      case (with :ok <- smoke_run_container(runner, cd, runtime.id, image, container),
                 :ok <- smoke_wait_for_gateway(runner, cd, container, timeout_ms),
                 :ok <- smoke_check_plugin(runner, cd, runtime.id, container) do
              :ok
            end) do
        :ok ->
          :ok

        {:error, _} = err ->
          # Capture container logs BEFORE the `after` clause does `rm -f`.
          # Without this the smoke failure is a black box — CI shows only
          # the error tuple and we have no way to know whether the
          # container crashed, hung at init, or is binding the wrong port.
          # The 2026-05-19 → 2026-05-25 smoke regression went a week
          # undiagnosed for exactly this reason.
          dump_container_diagnostics(runner, cd, container)
          err
      end
    after
      _ = runner.("docker", ["rm", "-f", container], cd: cd, stderr_to_stdout: true)
    end
  end

  defp dump_container_diagnostics(runner, cd, container) do
    safe_dump(runner, cd, container, "docker logs (tail 200)", [
      "logs",
      "--tail",
      "200",
      container
    ])

    safe_dump(runner, cd, container, "docker inspect (state)", [
      "inspect",
      "--format",
      "{{json .State}}",
      container
    ])
  end

  # Diagnostics MUST be best-effort — the original smoke error is what
  # the caller cares about; a raising-stub or missing-docker can't be
  # allowed to change the surfaced error.
  defp safe_dump(runner, cd, container, label, args) do
    IO.puts(:stderr, "\n=== smoke failed — #{label} for #{container} ===")

    try do
      case runner.("docker", args, cd: cd, into: "", stderr_to_stdout: true) do
        {out, _} -> IO.puts(:stderr, to_string(out))
        _ -> IO.puts(:stderr, "(unexpected runner return)")
      end
    rescue
      e -> IO.puts(:stderr, "(diagnostic skipped: #{Exception.message(e)})")
    end
  end

  @doc """
  Publish every runtime under `docker/runtimes/`. Stops at the first
  failure and returns it. CI calls this so adding a new runtime dir
  doesn't require touching the workflow yaml.
  """
  @spec publish_all(keyword()) :: :ok | {:error, term()}
  def publish_all(opts) do
    list(opts[:cd] || File.cwd!())
    |> Enum.reduce_while(:ok, fn %{id: id}, _ ->
      case publish(id, opts) do
        :ok -> {:cont, :ok}
        err -> {:halt, err}
      end
    end)
  end

  @doc """
  Ensure a Fly app exists at `registry.fly.io/gbrain-runtime-<id>`
  so `docker push` can write there. Fly's container registry refuses
  pushes to paths whose owning app doesn't exist —
  `NAME_UNKNOWN: app repository not found`. This is the chicken
  before the egg of `publish/2`.

  Shells `fly apps create <name> --org <org>` (modelled on
  `mix targets.fly_secrets`'s shell-out pattern). Idempotent — if
  the app already exists, returns `:ok` without changing state.

  ## Options

    * `:org` (string) — Fly org slug. Falls back to `FLY_ORG` env.
    * `:runner`, `:cd` — same as `build/2`.
  """
  @spec ensure_fly_app(String.t(), keyword()) :: :ok | {:error, term()}
  def ensure_fly_app(id, opts \\ []) do
    cd = opts[:cd] || File.cwd!()
    runner = opts[:runner] || (&default_runner/3)
    runtime = fetch!(id, cd)

    org =
      opts[:org] || System.get_env("FLY_ORG") ||
        raise "ensure_fly_app needs an org (:org opt or FLY_ORG env)"

    app_name = local_image(runtime)

    # `into: ""` overrides the default runner's stdio stream so we
    # actually capture flyctl's output as a binary — required because
    # we have to look at the message to detect "already exists" (the
    # idempotent path).
    case runner.("fly", ["apps", "create", app_name, "--org", org],
           cd: cd,
           into: "",
           stderr_to_stdout: true
         ) do
      {_, 0} ->
        :ok

      {out, _status} ->
        out_str = to_string(out)

        cond do
          # flyctl returns non-0 with a recognizable message when the
          # app already exists in our org. That's the expected
          # idempotent path on every re-run after the first.
          String.contains?(out_str, "Name has already been taken") -> :ok
          String.contains?(out_str, "already exists") -> :ok
          true -> {:error, {:fly_apps_create_failed, out_str}}
        end
    end
  end

  @doc """
  Run `ensure_fly_app/2` for every runtime under
  `docker/runtimes/`. Stops at the first failure. Setup tasks call
  this so adding a new runtime dir doesn't require remembering to
  pre-create the registry slot.
  """
  @spec ensure_fly_apps(keyword()) :: :ok | {:error, term()}
  def ensure_fly_apps(opts \\ []) do
    list(opts[:cd] || File.cwd!())
    |> Enum.reduce_while(:ok, fn %{id: id}, _ ->
      case ensure_fly_app(id, opts) do
        :ok -> {:cont, :ok}
        err -> {:halt, err}
      end
    end)
  end

  @doc """
  Verify every plan's pinned `docker.image:` resolves in its
  registry. The CI gate (`.github/workflows/runtime-image-gate.yml`)
  runs this on PRs that touch `priv/plans/**` or `docker/runtimes/**`
  so a plan bump can't merge ahead of the image being published.

  Uses `docker manifest inspect` per unique image — exit 0 means the
  manifest exists, non-zero means it doesn't. For images on
  `registry.fly.io/`, runs `docker login` first (Fly's registry is
  private, so unauthenticated inspects 401).

  Returns `:ok` when every image resolves, or
  `{:error, %{missing: [image_ref, ...]}}` listing the failures.

  ## Options

    * `:fly_token` — required only if any plan references
      `registry.fly.io/`. Falls back to `FLY_API_TOKEN` env.
    * `:runner`, `:cd` — same as `build/2` / `publish/2`.
  """
  @spec verify_plan_images(keyword()) :: :ok | {:error, %{missing: [String.t()]}}
  def verify_plan_images(opts \\ []) do
    cd = opts[:cd] || File.cwd!()
    runner = opts[:runner] || (&default_runner/3)

    images =
      GBrain.Plans.all()
      |> Enum.map(& &1.docker.image)
      |> Enum.uniq()

    needs_fly_login? = Enum.any?(images, &String.starts_with?(&1, "#{@registry}/"))

    with :ok <- maybe_fly_login(runner, cd, opts, needs_fly_login?) do
      missing = Enum.reject(images, &manifest_resolves?(runner, cd, &1))

      if missing == [], do: :ok, else: {:error, %{missing: missing}}
    end
  end

  # ── Internals ──────────────────────────────────────────────────

  # We pass the token via `-p <token>` rather than `--password-stdin`
  # because `System.cmd/3` doesn't pipe stdin (`:input` is a Port
  # option only). The runner-injection pattern wants the
  # System.cmd-shaped contract preserved so tests can stub one fn,
  # so we accept the small ps-leak risk: this only runs in CI
  # runners (ephemeral, single-tenant) and on developer machines
  # where the token's already in `.envrc` plaintext. Docker prints a
  # cosmetic warning about CLI passwords; ignore it.
  defp login(runner, cd, token) do
    case runner.("docker", ["login", @registry, "-u", "x", "-p", token],
           cd: cd,
           stderr_to_stdout: true
         ) do
      {_, 0} -> :ok
      {out, status} -> {:error, {:docker_login_failed, status, to_string(out)}}
    end
  end

  defp manifest_resolves?(runner, cd, image) do
    case runner.("docker", ["manifest", "inspect", image], cd: cd, stderr_to_stdout: true) do
      {_, 0} -> true
      _ -> false
    end
  end

  defp maybe_fly_login(_runner, _cd, _opts, false), do: :ok

  defp maybe_fly_login(runner, cd, opts, true) do
    fly_token = require_fly_token!(opts, "verify_plan_images")
    login(runner, cd, fly_token)
  end

  # Resolve the Fly token from either explicit opt or env. We accept
  # both `FLY_API_TOKEN` (CI / Fly secret convention) and
  # `FLY_ACCESS_TOKEN` (the variable flyctl reads, which is what
  # `.envrc` carries for local dev). Same value either way.
  defp require_fly_token!(opts, caller) do
    opts[:fly_token] || System.get_env("FLY_API_TOKEN") ||
      System.get_env("FLY_ACCESS_TOKEN") ||
      raise "#{caller} needs a Fly token (:fly_token opt, FLY_API_TOKEN, or FLY_ACCESS_TOKEN env)"
  end

  defp maybe_smoke(true, _runner, _cd, _runtime, _tags, _timeout, _repo_suffix), do: :ok

  defp maybe_smoke(false, runner, cd, runtime, [tag | _], timeout, repo_suffix) do
    smoke(runtime.id,
      tag: tag,
      timeout_ms: timeout,
      repo_suffix: repo_suffix,
      runner: runner,
      cd: cd
    )
  end

  # Per-runtime port + endpoint shapes. Keeping the map here (rather
  # than a dedicated file per runtime) keeps the contract scannable —
  # if you add a new runtime, you add an entry here and the smoke
  # will refuse to publish until both ports respond.
  defp smoke_endpoints("openclaw") do
    [
      {18_789, "/healthz", &(&1 in [200])},
      # 401 is what a no-JWT request gets when the plugin server is
      # alive and enforcing auth. A connection-refused (curl exit 7)
      # means the plugin didn't load — exactly the openclaw 2026.5.12
      # regression we want to catch.
      {18_790, "/gbrain/cron", &(&1 in [401])}
    ]
  end

  defp smoke_endpoints(other),
    do: raise("no smoke contract for runtime #{inspect(other)} — add one in smoke_endpoints/1")

  defp smoke_run_container(runner, cd, "openclaw" = id, image, container) do
    # The openclaw entrypoint fails fast without GATEWAY_AUTH_TOKEN
    # and the plugin won't bind 18790 without HARNESS_ID. Provide
    # synthetic values so the smoke is genuinely exercising the same
    # code path tenants would, minus a real Anthropic key (which the
    # entrypoint only warns about).
    #
    # OPENAI_API_KEY is also required because `gbrain init` (which the
    # entrypoint runs at boot to apply the local pglite schema) refuses
    # to complete without an embedding provider configured. Without it
    # the container exits with status 1 before the gateway ever binds
    # 18789, and the smoke times out 5 minutes later with no logs to
    # explain. The key is only checked for presence + shape at init
    # time; the embedding code path isn't reached by the smoke, so a
    # fake `sk-…` value is enough. This regression broke every
    # runtime-image publish from 2026-05-19 through 2026-05-25.
    args = [
      "run",
      "-d",
      "--rm=false",
      "--name",
      container,
      "-e",
      "HARNESS_ID=999",
      "-e",
      "GATEWAY_AUTH_TOKEN=smoke-test-token",
      "-e",
      "OPENAI_API_KEY=sk-smoke-test-not-a-real-key",
      image
    ]

    case runner.("docker", args, cd: cd, stderr_to_stdout: true) do
      {_, 0} -> :ok
      {out, status} -> {:error, {:smoke_docker_run_failed, id, status, to_string(out)}}
    end
  end

  defp smoke_wait_for_gateway(runner, cd, container, timeout_ms) do
    deadline = System.monotonic_time(:millisecond) + timeout_ms
    smoke_wait_loop(runner, cd, container, deadline)
  end

  defp smoke_wait_loop(runner, cd, container, deadline) do
    if System.monotonic_time(:millisecond) > deadline do
      {:error, {:smoke_gateway_timeout, container}}
    else
      case smoke_curl(runner, cd, container, 18_789, "/healthz") do
        {:ok, 200} ->
          :ok

        _ ->
          Process.sleep(2_000)
          smoke_wait_loop(runner, cd, container, deadline)
      end
    end
  end

  defp smoke_check_plugin(runner, cd, runtime_id, container) do
    endpoints = smoke_endpoints(runtime_id)

    Enum.reduce_while(endpoints, :ok, fn {port, path, accept?}, _ ->
      case smoke_curl(runner, cd, container, port, path) do
        {:ok, status} ->
          if accept?.(status),
            do: {:cont, :ok},
            else: {:halt, {:error, {:smoke_unexpected_status, port, path, status}}}

        {:error, reason} ->
          {:halt, {:error, {:smoke_probe_failed, port, path, reason}}}
      end
    end)
  end

  # `docker exec` curl from inside the container so we don't need to
  # Smoke probes the container via `docker exec` + curl from inside, so
  # we don't have to publish ports to the host or pick a free host port.
  # Use 127.0.0.1 (IPv4 loopback): the gateway in openclaw 2026.5.12+
  # binds IPv4 only, so `[::1]` (IPv6 loopback) gets connection-refused.
  # The plugin binds `::` dual-stack, which also accepts 127.0.0.1.
  defp smoke_curl(runner, cd, container, port, path) do
    url = "http://127.0.0.1:#{port}#{path}"

    case runner.(
           "docker",
           [
             "exec",
             container,
             "curl",
             "-sS",
             "-o",
             "/dev/null",
             "-w",
             "%{http_code}",
             "--max-time",
             "3",
             url
           ],
           cd: cd,
           into: "",
           stderr_to_stdout: true
         ) do
      {out, 0} ->
        case Integer.parse(to_string(out)) do
          {n, _} -> {:ok, n}
          :error -> {:error, {:bad_status_output, to_string(out)}}
        end

      {_, _} ->
        {:error, :curl_failed}
    end
  end

  defp push_each(runner, cd, runtime, tags, repo_suffix) do
    repo = registry_image(runtime, repo_suffix: repo_suffix)

    Enum.reduce_while(tags, :ok, fn tag, _ ->
      case runner.("docker", ["push", "#{repo}:#{tag}"],
             cd: cd,
             stderr_to_stdout: true
           ) do
        {_, 0} -> {:cont, :ok}
        {_, status} -> {:halt, {:error, {:docker_push_failed, tag, status}}}
      end
    end)
  end

  defp append_tags(args, _image, []), do: args

  defp append_tags(args, image, tags) do
    Enum.reduce(tags, args, fn tag, acc -> acc ++ ["-t", "#{image}:#{tag}"] end)
  end

  defp maybe_append_legacy(args, false), do: args
  defp maybe_append_legacy(args, true), do: args ++ ["-t", @legacy_local_tag]

  # Default runner streams output line-by-line so dev `mix` invocations
  # show docker's progress in real time. Callers wanting silent capture
  # can pass their own runner.
  defp default_runner(cmd, args, opts) do
    System.cmd(
      cmd,
      args,
      Keyword.merge([into: IO.stream(:stdio, :line)], opts)
    )
  end
end
