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
  """
  @spec registry_image(runtime() | String.t()) :: String.t()
  def registry_image(%{id: id}), do: "#{@registry}/#{@image_prefix}-#{id}"
  def registry_image(id) when is_binary(id), do: "#{@registry}/#{@image_prefix}-#{id}"

  @doc """
  Build a runtime image locally.

  ## Options

    * `:tags` (list of strings, default `["dev"]`) — local tags
      applied as `gbrain-runtime-<id>:<tag>`.
    * `:registry_tags` (list of strings, default `[]`) — registry
      tags applied as `registry.fly.io/gbrain-runtime-<id>:<tag>`,
      so a follow-on `docker push` finds them.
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
    legacy? = Keyword.get(opts, :legacy_dev_tag?, true)
    runner = opts[:runner] || (&default_runner/3)

    args =
      ["build"]
      |> append_tags(local_image(runtime), tags)
      |> append_tags(registry_image(runtime), registry_tags)
      |> maybe_append_legacy(legacy? and "dev" in tags)
      |> Kernel.++(["-f", runtime.dockerfile, "."])

    case runner.("docker", args, cd: cd, stderr_to_stdout: true) do
      {_, 0} -> :ok
      {_, status} -> {:error, {:docker_build_failed, status}}
    end
  end

  @doc """
  Build and push a runtime image to the Fly container registry.

  Sequence: `docker login` → `docker build` (registry-tagged only,
  no legacy dev tag) → `docker push` per tag.

  ## Options

    * `:tags` (required, non-empty list of strings) — pushed as
      `registry.fly.io/gbrain-runtime-<id>:<tag>`.
    * `:fly_token` (string) — Fly API token piped to
      `docker login --password-stdin`. Falls back to the
      `FLY_API_TOKEN` env var.
    * `:runner`, `:cd` — same as `build/2`.
  """
  @spec publish(String.t(), keyword()) :: :ok | {:error, term()}
  def publish(id, opts) do
    tags =
      case Keyword.get(opts, :tags) do
        [_ | _] = ts -> ts
        _ -> raise "publish/2 requires :tags as a non-empty list"
      end

    fly_token =
      opts[:fly_token] || System.get_env("FLY_API_TOKEN") ||
        raise "publish/2 needs a Fly token (:fly_token opt or FLY_API_TOKEN env)"

    cd = opts[:cd] || File.cwd!()
    runner = opts[:runner] || (&default_runner/3)
    runtime = fetch!(id, cd)

    with :ok <- login(runner, cd, fly_token),
         :ok <-
           build(id,
             tags: [],
             registry_tags: tags,
             legacy_dev_tag?: false,
             runner: runner,
             cd: cd
           ),
         :ok <- push_each(runner, cd, runtime, tags) do
      :ok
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

  # ── Internals ──────────────────────────────────────────────────

  defp login(runner, cd, token) do
    case runner.("docker", ["login", @registry, "-u", "x", "--password-stdin"],
           cd: cd,
           input: token,
           stderr_to_stdout: true
         ) do
      {_, 0} -> :ok
      {out, status} -> {:error, {:docker_login_failed, status, to_string(out)}}
    end
  end

  defp push_each(runner, cd, runtime, tags) do
    Enum.reduce_while(tags, :ok, fn tag, _ ->
      case runner.("docker", ["push", "#{registry_image(runtime)}:#{tag}"],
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
