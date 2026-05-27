defmodule GBrain.RuntimeImagesTest do
  # async: false because some tests touch FLY_API_TOKEN env var.
  use ExUnit.Case, async: false

  alias GBrain.RuntimeImages

  # ── Discovery ─────────────────────────────────────────────────

  describe "list/0" do
    test "finds runtimes by Dockerfile presence" do
      runtimes = RuntimeImages.list()

      assert Enum.any?(runtimes, &(&1.id == "openclaw")),
             "openclaw runtime should be discovered under docker/runtimes/openclaw"

      openclaw = Enum.find(runtimes, &(&1.id == "openclaw"))
      assert openclaw.dockerfile == "docker/runtimes/openclaw/Dockerfile"
      assert openclaw.path == "docker/runtimes/openclaw"
    end

    test "ignores directories without a Dockerfile" do
      tmp = Path.join(System.tmp_dir!(), "rt-#{System.unique_integer([:positive])}")
      File.mkdir_p!(Path.join([tmp, "docker", "runtimes", "good"]))
      File.mkdir_p!(Path.join([tmp, "docker", "runtimes", "empty"]))
      File.write!(Path.join([tmp, "docker", "runtimes", "good", "Dockerfile"]), "FROM scratch\n")

      try do
        runtimes = RuntimeImages.list(tmp)
        assert Enum.map(runtimes, & &1.id) == ["good"]
      after
        File.rm_rf!(tmp)
      end
    end
  end

  describe "fetch!/1" do
    test "raises with known ids when runtime is unknown" do
      assert_raise RuntimeError, ~r/Unknown runtime "bogus"/, fn ->
        RuntimeImages.fetch!("bogus")
      end
    end
  end

  # ── Structural-properties gate ─────────────────────────────────
  # Every runtime image declares a HEALTHCHECK (per
  # `CLAUDE.md` → "Every runtime image declares a HEALTHCHECK").
  # `Adapters.Docker.machine_health/2` and the Fly `services.checks`
  # block both rely on this. Without it, machines boot as
  # `health = :unknown` forever and the mothership monitor warns on
  # every probe. Closes the aspirational CLAUDE.md note about a CI
  # grep gate.
  describe "every runtime Dockerfile" do
    setup do
      {:ok, runtimes: RuntimeImages.list()}
    end

    test "declares a HEALTHCHECK directive", %{runtimes: runtimes} do
      for runtime <- runtimes do
        contents = File.read!(runtime.dockerfile)

        assert contents =~ ~r/^HEALTHCHECK\s/m,
               "#{runtime.id}'s Dockerfile is missing a HEALTHCHECK. " <>
                 "See docs/healthcheck.md for the contract."
      end
    end

    test "declares /data as a VOLUME (customer-data persistence)", %{runtimes: runtimes} do
      # /data is where the agent + brain write everything we
      # promise to keep across container restarts (gbrain Postgres
      # data dir, openclaw config, MCP registrations, anthropic auth).
      # Without
      # a `VOLUME /data` directive, `docker run` without an explicit
      # mount would put the data in the writable container layer —
      # gone the moment the container is recreated. Fly explicitly
      # mounts a named volume regardless, but the directive is the
      # documented persistence intent at Dockerfile-read time and
      # is the safety net for any non-Fly docker run.
      for runtime <- runtimes do
        contents = File.read!(runtime.dockerfile)

        assert contents =~ ~r/^VOLUME\s+.*\/data\b/m,
               "#{runtime.id}'s Dockerfile must declare `VOLUME /data` — " <>
                 "the agent + brain write their state there and we lose " <>
                 "customer data on container recreate without it."
      end
    end
  end

  describe "image naming" do
    test "local_image is gbrain-runtime-<id>" do
      assert RuntimeImages.local_image("openclaw") == "gbrain-runtime-openclaw"
    end

    test "registry_image is registry.fly.io/gbrain-runtime-<id>" do
      assert RuntimeImages.registry_image("openclaw") ==
               "registry.fly.io/gbrain-runtime-openclaw"
    end

    test "registry_image with :repo_suffix appends to the repo name" do
      assert RuntimeImages.registry_image("openclaw", repo_suffix: "prod") ==
               "registry.fly.io/gbrain-runtime-openclaw-prod"
    end

    test "registry_image with nil or empty :repo_suffix is unchanged" do
      assert RuntimeImages.registry_image("openclaw", repo_suffix: nil) ==
               "registry.fly.io/gbrain-runtime-openclaw"

      assert RuntimeImages.registry_image("openclaw", repo_suffix: "") ==
               "registry.fly.io/gbrain-runtime-openclaw"
    end
  end

  # ── build/2 ───────────────────────────────────────────────────

  describe "build/2" do
    test "default tags add agent-namespaced :dev + legacy gbrain-runtime:dev" do
      {runner, calls} = recording_runner({"", 0})

      assert :ok = RuntimeImages.build("openclaw", runner: runner)

      [{"docker", args, _opts}] = get_calls(calls)
      assert "build" in args
      assert "gbrain-runtime-openclaw:dev" in args

      assert "gbrain-runtime:dev" in args,
             "legacy gbrain-runtime:dev tag must be added so the dev Docker adapter still resolves the image"

      assert "-f" in args
      assert "docker/runtimes/openclaw/Dockerfile" in args
      assert "." in args
    end

    test "registry_tags + legacy_dev_tag?: false produces a registry-only invocation" do
      {runner, calls} = recording_runner({"", 0})

      assert :ok =
               RuntimeImages.build("openclaw",
                 tags: [],
                 registry_tags: ["abc123", "latest"],
                 legacy_dev_tag?: false,
                 runner: runner
               )

      [{"docker", args, _}] = get_calls(calls)
      refute "gbrain-runtime:dev" in args
      refute "gbrain-runtime-openclaw:dev" in args
      assert "registry.fly.io/gbrain-runtime-openclaw:abc123" in args
      assert "registry.fly.io/gbrain-runtime-openclaw:latest" in args
    end

    test "non-zero docker exit returns {:error, {:docker_build_failed, status}}" do
      runner = fn _, _, _ -> {"oops", 2} end
      assert {:error, {:docker_build_failed, 2}} = RuntimeImages.build("openclaw", runner: runner)
    end

    test "raises for unknown runtime id" do
      assert_raise RuntimeError, ~r/Unknown runtime/, fn ->
        RuntimeImages.build("nonesuch", runner: fn _, _, _ -> {"", 0} end)
      end
    end
  end

  # ── publish/2 ─────────────────────────────────────────────────

  describe "publish/2" do
    test "logs in, builds with registry tags only, then pushes each tag in order" do
      # skip_smoke? keeps the call sequence focused on the
      # build+push contract this test was written to lock down.
      # The smoke path has its own coverage further down.
      {runner, calls} = recording_runner({"", 0})

      assert :ok =
               RuntimeImages.publish("openclaw",
                 tags: ["abc123", "latest"],
                 fly_token: "fake-token",
                 skip_smoke?: true,
                 runner: runner
               )

      invocations = get_calls(calls)
      verbs = Enum.map(invocations, fn {"docker", [verb | _], _} -> verb end)
      assert verbs == ["login", "buildx", "push", "push"]

      # login: registry + token in argv (System.cmd/3 doesn't pipe stdin,
      # so we accept the cosmetic ps-leak warning from docker)
      {"docker", login_args, _login_opts} = Enum.at(invocations, 0)
      assert "registry.fly.io" in login_args
      assert "fake-token" in login_args
      assert "-p" in login_args

      # build: registry tags only, no legacy dev tag. Cross-platform
      # builds use `docker buildx build --load` instead of plain
      # `docker build` — the legacy builder fails partway through
      # multi-stage cross-builds on Apple Silicon. `--load` puts the
      # image in the local docker store so the subsequent `push` can
      # find it.
      {"docker", build_args, _} = Enum.at(invocations, 1)
      assert ["buildx", "build", "--load" | _] = build_args
      assert "registry.fly.io/gbrain-runtime-openclaw:abc123" in build_args
      assert "registry.fly.io/gbrain-runtime-openclaw:latest" in build_args
      refute "gbrain-runtime:dev" in build_args, "publish must not bake the dev legacy local tag"
      refute "gbrain-runtime-openclaw:dev" in build_args

      # build: forces linux/amd64 — Fly Machines run amd64, and a
      # naive `docker build` on Apple Silicon produces an arm64
      # image that fails at boot with `Exec format error`.
      assert "--platform" in build_args
      platform_idx = Enum.find_index(build_args, &(&1 == "--platform"))
      assert Enum.at(build_args, platform_idx + 1) == "linux/amd64"

      # push: one per tag, in order
      {"docker", push1, _} = Enum.at(invocations, 2)
      {"docker", push2, _} = Enum.at(invocations, 3)
      assert push1 == ["push", "registry.fly.io/gbrain-runtime-openclaw:abc123"]
      assert push2 == ["push", "registry.fly.io/gbrain-runtime-openclaw:latest"]
    end

    test "raises when :tags is missing or empty" do
      runner = fn _, _, _ -> {"", 0} end

      assert_raise RuntimeError, ~r/non-empty list/, fn ->
        RuntimeImages.publish("openclaw", tags: [], fly_token: "x", runner: runner)
      end

      assert_raise RuntimeError, ~r/non-empty list/, fn ->
        RuntimeImages.publish("openclaw", fly_token: "x", runner: runner)
      end
    end

    test "raises when no Fly token is available (opt or env)" do
      with_no_fly_tokens(fn ->
        assert_raise RuntimeError, ~r/Fly token/, fn ->
          RuntimeImages.publish("openclaw",
            tags: ["x"],
            runner: fn _, _, _ -> {"", 0} end
          )
        end
      end)
    end

    test "surfaces login failure without continuing to build/push" do
      runner = fn
        "docker", ["login" | _], _ -> {"bad token", 1}
        "docker", _, _ -> raise "must not run after login fails"
      end

      assert {:error, {:docker_login_failed, 1, "bad token"}} =
               RuntimeImages.publish("openclaw",
                 tags: ["x"],
                 fly_token: "fake",
                 skip_smoke?: true,
                 runner: runner
               )
    end

    test "surfaces push failure of a specific tag and stops at it" do
      runner = fn
        "docker", ["login" | _], _ -> {"", 0}
        "docker", ["buildx", "build" | _], _ -> {"", 0}
        "docker", ["push", "registry.fly.io/gbrain-runtime-openclaw:bad"], _ -> {"", 1}
        "docker", ["push", _], _ -> raise "must stop at first failed push"
      end

      assert {:error, {:docker_push_failed, "bad", 1}} =
               RuntimeImages.publish("openclaw",
                 tags: ["bad", "after"],
                 fly_token: "fake",
                 skip_smoke?: true,
                 runner: runner
               )
    end

    test "runs the smoke step between build and push by default" do
      # Catches breaks like the openclaw 2026.5.12 plugin regression
      # before they reach tenants: any failure during smoke must
      # halt before push, so a broken image can't get tagged.
      runner = fn
        "docker", ["login" | _], _ ->
          {"", 0}

        "docker", ["buildx", "build" | _], _ ->
          {"", 0}

        # pre-cleanup `rm -f` on the unique container name
        "docker", ["rm", "-f", _container], _ ->
          {"", 0}

        # start the smoke container
        "docker", ["run", "-d" | _], _ ->
          {"", 0}

        # gateway /healthz returns 200
        "docker", ["exec", _, "curl", _, _, _, _, _, _, _, "http://127.0.0.1:18789/healthz"], _ ->
          {"200", 0}

        # plugin /gbrain/cron returns 401 (plugin loaded + auth enforced)
        "docker",
        ["exec", _, "curl", _, _, _, _, _, _, _, "http://127.0.0.1:18790/gbrain/cron"],
        _ ->
          {"401", 0}

        "docker", ["push" | _], _ ->
          {"", 0}
      end

      assert :ok =
               RuntimeImages.publish("openclaw",
                 tags: ["latest"],
                 fly_token: "fake",
                 runner: runner
               )
    end

    test "smoke passes OPENAI_API_KEY so gbrain init doesn't bail at boot (regression: smoke blackout 2026-05-19→2026-05-25)" do
      # Without an embedding provider key, `gbrain init` at container
      # boot exits with status 1 and the gateway never binds 18789.
      # The smoke then times out 5 minutes later with no logs. This
      # test pins the env so the smoke can't silently regress that way
      # again.
      run_args = self()

      runner = fn
        "docker", ["login" | _], _ ->
          {"", 0}

        "docker", ["buildx", "build" | _], _ ->
          {"", 0}

        "docker", ["rm", "-f", _container], _ ->
          {"", 0}

        "docker", ["run", "-d" | _] = args, _ ->
          send(run_args, {:docker_run, args})
          {"", 0}

        "docker", ["exec", _, "curl" | rest], _ ->
          url = List.last(rest)

          cond do
            String.contains?(url, ":18789") -> {"200", 0}
            String.contains?(url, ":18790") -> {"401", 0}
            true -> {"", 7}
          end

        "docker", ["push" | _], _ ->
          {"", 0}
      end

      assert :ok =
               RuntimeImages.publish("openclaw",
                 tags: ["latest"],
                 fly_token: "fake",
                 runner: runner
               )

      assert_received {:docker_run, args}

      env_pairs =
        args
        |> Enum.chunk_every(2, 1, :discard)
        |> Enum.flat_map(fn
          ["-e", v] -> [v]
          _ -> []
        end)

      assert Enum.any?(env_pairs, &String.starts_with?(&1, "OPENAI_API_KEY=")),
             "smoke must pass OPENAI_API_KEY so gbrain init succeeds; got env: #{inspect(env_pairs)}"

      assert Enum.any?(env_pairs, &String.starts_with?(&1, "HARNESS_ID=")),
             "smoke must still pass HARNESS_ID for the plugin port"

      assert Enum.any?(env_pairs, &String.starts_with?(&1, "GATEWAY_AUTH_TOKEN=")),
             "smoke must still pass GATEWAY_AUTH_TOKEN for the gateway"
    end

    test "halts publish when the plugin port doesn't respond (regression: openclaw 2026.5.12)" do
      runner = fn
        "docker", ["login" | _], _ ->
          {"", 0}

        "docker", ["buildx", "build" | _], _ ->
          {"", 0}

        "docker", ["rm", "-f", _container], _ ->
          {"", 0}

        "docker", ["run", "-d" | _], _ ->
          {"", 0}

        "docker", ["exec", _, "curl" | rest], _ ->
          url = List.last(rest)

          cond do
            String.contains?(url, ":18789") -> {"200", 0}
            # plugin port refused: simulates the exact failure mode
            # where openclaw boots cleanly but our plugin never binds
            String.contains?(url, ":18790") -> {"", 7}
            true -> raise "unexpected curl url: #{url}"
          end

        "docker", ["push" | _], _ ->
          raise "push must not run when smoke fails — that's the whole point"
      end

      assert {:error, {:smoke_probe_failed, 18_790, "/gbrain/cron", _}} =
               RuntimeImages.publish("openclaw",
                 tags: ["latest"],
                 fly_token: "fake",
                 runner: runner
               )
    end

    test ":repo_suffix targets the suffixed registry repo for build, smoke, and push" do
      # CI runs publish/2 twice in one workflow — once with no suffix
      # (staging Fly org's registry) and once with `prod` (production
      # Fly org's registry). Same built image, two destinations.
      # Smoke-skipped here to keep the assertion focused on the
      # repo-name plumbing across build + push.
      {runner, calls} = recording_runner({"", 0})

      assert :ok =
               RuntimeImages.publish("openclaw",
                 tags: ["abc123", "latest"],
                 fly_token: "fake-token",
                 skip_smoke?: true,
                 repo_suffix: "prod",
                 runner: runner
               )

      invocations = get_calls(calls)
      {"docker", build_args, _} = Enum.at(invocations, 1)

      assert "registry.fly.io/gbrain-runtime-openclaw-prod:abc123" in build_args
      assert "registry.fly.io/gbrain-runtime-openclaw-prod:latest" in build_args
      refute "registry.fly.io/gbrain-runtime-openclaw:abc123" in build_args
      refute "registry.fly.io/gbrain-runtime-openclaw:latest" in build_args

      {"docker", push1, _} = Enum.at(invocations, 2)
      {"docker", push2, _} = Enum.at(invocations, 3)
      assert push1 == ["push", "registry.fly.io/gbrain-runtime-openclaw-prod:abc123"]
      assert push2 == ["push", "registry.fly.io/gbrain-runtime-openclaw-prod:latest"]
    end

    test ":repo_suffix flows into smoke so it boots the suffixed image" do
      # If smoke smoked the canonical image while build/push targeted
      # the suffixed one, the smoke would pull a stale image (or fail
      # to find one). Pin the smoke runs the image we just built.
      run_args = self()

      runner = fn
        "docker", ["login" | _], _ ->
          {"", 0}

        "docker", ["buildx", "build" | _], _ ->
          {"", 0}

        "docker", ["rm", "-f", _container], _ ->
          {"", 0}

        "docker", ["run", "-d" | _] = args, _ ->
          send(run_args, {:docker_run, args})
          {"", 0}

        "docker", ["exec", _, "curl" | rest], _ ->
          url = List.last(rest)

          cond do
            String.contains?(url, ":18789") -> {"200", 0}
            String.contains?(url, ":18790") -> {"401", 0}
            true -> {"", 7}
          end

        "docker", ["push" | _], _ ->
          {"", 0}
      end

      assert :ok =
               RuntimeImages.publish("openclaw",
                 tags: ["latest"],
                 fly_token: "fake-token",
                 repo_suffix: "prod",
                 runner: runner
               )

      assert_received {:docker_run, args}

      assert "registry.fly.io/gbrain-runtime-openclaw-prod:latest" in args,
             "smoke must boot the suffixed image, not the canonical one"
    end

    test "--skip-smoke? bypasses smoke entirely" do
      runner = fn
        "docker", ["login" | _], _ -> {"", 0}
        "docker", ["buildx", "build" | _], _ -> {"", 0}
        "docker", ["run", "-d" | _], _ -> raise "smoke must be skipped"
        "docker", ["exec" | _], _ -> raise "smoke must be skipped"
        "docker", ["rm", "-f", _], _ -> raise "smoke must be skipped"
        "docker", ["push" | _], _ -> {"", 0}
      end

      assert :ok =
               RuntimeImages.publish("openclaw",
                 tags: ["latest"],
                 fly_token: "fake",
                 skip_smoke?: true,
                 runner: runner
               )
    end
  end

  # ── publish_all/1 ─────────────────────────────────────────────

  describe "publish_all/1" do
    test "publishes every runtime and stops on first failure" do
      {runner, calls} = recording_runner({"", 0})

      assert :ok =
               RuntimeImages.publish_all(
                 tags: ["x"],
                 fly_token: "fake",
                 skip_smoke?: true,
                 runner: runner
               )

      invocations = get_calls(calls)
      # at minimum: login + build + push (per runtime). With one runtime
      # (openclaw) that's exactly 3 invocations.
      assert length(invocations) >= 3

      assert Enum.any?(invocations, fn {_, args, _} ->
               "registry.fly.io/gbrain-runtime-openclaw:x" in args
             end)
    end
  end

  # ── ensure_fly_app/2 ──────────────────────────────────────────

  describe "ensure_fly_app/2" do
    test "shells `fly apps create <gbrain-runtime-id> --org <org>`" do
      {runner, calls} = recording_runner({"", 0})

      assert :ok = RuntimeImages.ensure_fly_app("openclaw", org: "gbrain", runner: runner)

      [{"fly", args, _}] = get_calls(calls)
      assert args == ["apps", "create", "gbrain-runtime-openclaw", "--org", "gbrain"]
    end

    test "treats `Name has already been taken` as :ok (idempotent)" do
      runner = fn _, _, _ ->
        {"Error: Name has already been taken: ...", 1}
      end

      assert :ok = RuntimeImages.ensure_fly_app("openclaw", org: "gbrain", runner: runner)
    end

    test "treats `already exists` as :ok (idempotent)" do
      runner = fn _, _, _ ->
        {"Error: app already exists in this org", 1}
      end

      assert :ok = RuntimeImages.ensure_fly_app("openclaw", org: "gbrain", runner: runner)
    end

    test "returns error tuple for non-idempotent flyctl failures" do
      runner = fn _, _, _ ->
        {"Error: not authorized", 1}
      end

      assert {:error, {:fly_apps_create_failed, msg}} =
               RuntimeImages.ensure_fly_app("openclaw", org: "gbrain", runner: runner)

      assert msg =~ "not authorized"
    end

    test "raises if no org is provided (opt or env)" do
      original = System.get_env("FLY_ORG")
      System.delete_env("FLY_ORG")

      try do
        assert_raise RuntimeError, ~r/FLY_ORG/, fn ->
          RuntimeImages.ensure_fly_app("openclaw", runner: fn _, _, _ -> {"", 0} end)
        end
      after
        if original, do: System.put_env("FLY_ORG", original)
      end
    end
  end

  describe "ensure_fly_apps/1" do
    test "iterates every runtime, calling ensure_fly_app for each" do
      {runner, calls} = recording_runner({"", 0})

      assert :ok = RuntimeImages.ensure_fly_apps(org: "gbrain", runner: runner)

      invocations = get_calls(calls)
      # one runtime today (openclaw), so exactly one fly call.
      assert length(invocations) >= 1

      assert Enum.any?(invocations, fn {_, args, _} ->
               args == ["apps", "create", "gbrain-runtime-openclaw", "--org", "gbrain"]
             end)
    end
  end

  # ── verify_plan_images/1 ──────────────────────────────────────

  describe "verify_plan_images/1" do
    test "logs into Fly registry once, then inspects each unique plan image" do
      {runner, calls} = recording_runner({"", 0})

      assert :ok = RuntimeImages.verify_plan_images(fly_token: "fake", runner: runner)

      invocations = get_calls(calls)
      verbs = Enum.map(invocations, fn {"docker", [verb | _], _} -> verb end)

      # Every shipping plan currently pins the same fly registry image,
      # so verbs == ["login", "manifest"] (one inspect per unique image).
      assert "login" in verbs
      assert "manifest" in verbs

      manifest_call = Enum.find(invocations, fn {_, [v | _], _} -> v == "manifest" end)
      assert manifest_call != nil

      {"docker", ["manifest", "inspect", image], _} = manifest_call
      assert String.starts_with?(image, "registry.fly.io/gbrain-runtime-")
    end

    test "returns {:error, %{missing: [...]}} when manifest inspect fails" do
      runner = fn
        "docker", ["login" | _], _ ->
          {"", 0}

        "docker", ["manifest", "inspect", _img], _ ->
          {"manifest unknown", 1}
      end

      assert {:error, %{missing: missing}} =
               RuntimeImages.verify_plan_images(fly_token: "fake", runner: runner)

      assert missing != []
      assert Enum.all?(missing, &String.starts_with?(&1, "registry.fly.io/"))
    end

    test "raises when a fly-registry image needs a token but none is provided" do
      with_no_fly_tokens(fn ->
        assert_raise RuntimeError, ~r/Fly token/, fn ->
          RuntimeImages.verify_plan_images(runner: fn _, _, _ -> {"", 0} end)
        end
      end)
    end

    test "surfaces login failure without continuing to inspect" do
      runner = fn
        "docker", ["login" | _], _ -> {"bad token", 1}
        "docker", _, _ -> raise "must not run after login fails"
      end

      assert {:error, {:docker_login_failed, 1, "bad token"}} =
               RuntimeImages.verify_plan_images(fly_token: "fake", runner: runner)
    end

    test "deduplicates plans pointing at the same image (one inspect per unique ref)" do
      {runner, calls} = recording_runner({"", 0})

      :ok = RuntimeImages.verify_plan_images(fly_token: "fake", runner: runner)

      manifest_calls =
        get_calls(calls)
        |> Enum.filter(fn {_, [v | _], _} -> v == "manifest" end)

      # Both starter and pro currently pin the same image, so we expect
      # exactly one inspect. Adding a plan with a distinct image will
      # legitimately bump this — update the test deliberately when that
      # happens.
      images_inspected =
        manifest_calls
        |> Enum.map(fn {_, ["manifest", "inspect", img], _} -> img end)
        |> Enum.uniq()

      assert length(images_inspected) == length(manifest_calls),
             "must not inspect the same image twice; got #{inspect(manifest_calls)}"
    end
  end

  # ── helpers ────────────────────────────────────────────────────

  # Returns {runner_fn, agent_pid}. The agent collects every call as
  # `{cmd, args, opts}` so tests can assert on argv vectors and on
  # things like the :input opt (token piped to stdin for login).
  defp recording_runner(default_return) do
    {:ok, pid} = Agent.start_link(fn -> [] end)

    runner = fn cmd, args, opts ->
      Agent.update(pid, fn list -> list ++ [{cmd, args, opts}] end)
      default_return
    end

    {runner, pid}
  end

  defp get_calls(pid), do: Agent.get(pid, & &1)

  # Both FLY_API_TOKEN and FLY_ACCESS_TOKEN are accepted fallbacks; a
  # "no token" assertion has to clear both, then restore.
  defp with_no_fly_tokens(fun) do
    api = System.get_env("FLY_API_TOKEN")
    access = System.get_env("FLY_ACCESS_TOKEN")
    System.delete_env("FLY_API_TOKEN")
    System.delete_env("FLY_ACCESS_TOKEN")

    try do
      fun.()
    after
      if api, do: System.put_env("FLY_API_TOKEN", api)
      if access, do: System.put_env("FLY_ACCESS_TOKEN", access)
    end
  end
end
