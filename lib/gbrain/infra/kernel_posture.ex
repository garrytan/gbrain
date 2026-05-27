defmodule GBrain.Infra.KernelPosture do
  @moduledoc """
  Per-runtime Linux kernel posture — capability allow-list, seccomp
  profile, read-only mount intent. The shape every adapter
  (`Adapters.Docker`, `Adapters.Fly`) applies when creating a tenant
  machine.

  ## Doctrine (generic)

  Tenants run untrusted code (the agent, plugin packages, fetched
  docs, prompt-injected payloads). Even with `gbrain` as the
  workload uid and the openclaw tool policy enforced, an LLM
  jailbreak or supply-chain compromise can mutate gbrain-owned files
  inside the container. The kernel-level fence — drop every Linux
  capability we don't actually need, apply the default seccomp
  profile, keep image-baked code paths immutable at runtime — is the
  defense-in-depth layer that bounds what code-execution-as-gbrain
  can do.

  Three knobs:

    * **`cap_drop`** — start by dropping `["ALL"]` and selectively
      re-add via `cap_add`. The runtime's bounding set then ceilings
      what *any* process in the container can hold, regardless of
      uid.
    * **`seccomp`** — Docker's default profile blocks ~44 syscalls
      no normal workload needs (`kexec_load`, `add_key`,
      `move_mount`, etc.). We don't ship a custom tightening today;
      see the `:openclaw` profile rationale below.
    * **`read_only_paths`** — paths that should be mounted
      read-only when the platform supports it (image-baked code
      under `/opt/*` is the obvious one). Today this is intent-only
      on both adapters — the image-side invariant from
      `docs/runbooks/harness-runtime-invariants.md` (image-baked
      code never written at runtime) carries the contract; the
      kernel-enforced version is filed for a follow-up.

  ## Per-runtime details

  Per the [Runtime namespacing](https://github.com/overtonxyz/gbrain/issues/253)
  section of #253: "the empirically-discovered minimum capability
  set is per-runtime — openclaw + postgres + autopilot have one
  set; hermes might need a different one."

  When a new runtime lands at `docker/runtimes/<id>/`, repeat the
  empirical discovery (boot with `--cap-drop=ALL`, add back what
  fails) and add an `:<id>` clause here.
  """

  @typedoc """
  Capability name as Docker/runc accept it — uppercase, no `CAP_`
  prefix (so `"CHOWN"` not `"CAP_CHOWN"`). Matches the strings the
  Docker CLI hands to libcontainer.
  """
  @type capability :: String.t()

  @typedoc """
  Per-runtime kernel posture. `cap_drop` is normally `["ALL"]` so
  the bounding set is empty by default and `cap_add` reads as the
  explicit allow-list.
  """
  @type posture :: %{
          cap_drop: [capability()],
          cap_add: [capability()],
          seccomp: :default | {:profile, String.t()},
          read_only_paths: [String.t()],
          rationale: String.t()
        }

  # ── openclaw ────────────────────────────────────────────────────
  #
  # Empirically discovered 2026-05-27 by booting
  # `gbrain-runtime-openclaw:dev` under `docker run --cap-drop=ALL`
  # repeatedly, adding back the next capability the entrypoint /
  # supervisord / postgres / openclaw daemon needed.
  #
  # Each entry below is paired with the operation that needs it.
  # If you change the entrypoint, supervisord.conf, or add a new
  # daemon to the runtime, re-run the empirical discovery and
  # update this list.
  #
  #   CHOWN            — entrypoint's `chown -R gbrain:gbrain /data`
  #                      on every boot (the volume rehydrates
  #                      root-owned on Fly; idempotent chown is
  #                      load-bearing — see invariant #4 in
  #                      docs/runbooks/harness-runtime-invariants.md).
  #
  #   SETUID + SETGID  — entrypoint's `runuser -u gbrain --` for
  #                      the bootstrap phase, AND the mothership's
  #                      exec wrap (`Adapters.Fly.wrap_exec_as_gbrain/1`,
  #                      `Adapters.Docker.exec/3`'s `--user gbrain`
  #                      argv).
  #
  #   KILL             — supervisord (root) sending SIGTERM/SIGHUP
  #                      to gbrain-uid child programs on
  #                      restart/HUP. Without this, every
  #                      supervisor-driven restart of openclaw /
  #                      postgres / autopilot raises
  #                      `PermissionError: [Errno 1] Operation not
  #                      permitted` and the container wedges.
  #
  #   DAC_READ_SEARCH  — entrypoint's chown of dirs the gbrain user
  #                      already owns at mode 0700 (postgres's
  #                      `$HOME/.gbrain/pg/`). Without this, root's
  #                      recursive chown fails with `cannot read
  #                      directory '/data/.gbrain/pg': Permission
  #                      denied` on warm boot.
  @openclaw %{
    cap_drop: ["ALL"],
    cap_add: ["CHOWN", "SETUID", "SETGID", "KILL", "DAC_READ_SEARCH"],
    seccomp: :default,
    read_only_paths: ["/opt"],
    rationale:
      "Empirically minimal set for openclaw + postgres + autopilot + supervisord. " <>
        "Source: docs/runbooks/harness-runtime-invariants.md ('kernel posture')."
  }

  @doc """
  Look up the posture for a runtime by its id (`docker/runtimes/<id>/`
  folder name). Raises with the known runtimes if unknown — better
  to fail provisioning loudly than silently apply no kernel fence.
  """
  @spec for_runtime!(String.t() | atom()) :: posture()
  def for_runtime!(:openclaw), do: @openclaw
  def for_runtime!("openclaw"), do: @openclaw

  def for_runtime!(other) do
    raise ArgumentError, """
    GBrain.Infra.KernelPosture.for_runtime!/1 has no posture for #{inspect(other)}.

    When a new runtime lands at `docker/runtimes/<id>/`, do the empirical
    capability discovery (see the module docstring) and add an `:<id>`
    clause here. Missing-on-purpose is not a defensible state; a brain
    that ships without a kernel fence is a Sev1.
    """
  end

  @doc """
  Resolve the runtime id from a pinned image ref. Mothership stamps
  `plan.docker.image` into `Machine.image_ref`, which looks like
  `registry.fly.io/gbrain-runtime-openclaw:<tag>` or
  `gbrain-runtime-openclaw:dev`.

  Returns nil when the ref doesn't match the convention so the
  caller can decide whether to fail or fall through to a default.
  """
  @spec runtime_id_from_image(String.t() | nil) :: String.t() | nil
  def runtime_id_from_image(nil), do: nil

  def runtime_id_from_image(ref) when is_binary(ref) do
    # Strip registry + tag, leaving `gbrain-runtime-<id>`. Then drop
    # the `gbrain-runtime-` prefix. Matches:
    #   registry.fly.io/gbrain-runtime-openclaw:abc
    #   registry.fly.io/gbrain-runtime-openclaw-prod:latest
    #   gbrain-runtime-openclaw:dev
    #   gbrain-runtime:dev          (legacy single-runtime tag)
    name = ref |> String.split("/") |> List.last() |> String.split(":") |> List.first()

    cond do
      name == "gbrain-runtime" ->
        # Legacy `gbrain-runtime:dev` predates the per-runtime
        # naming; today the only thing baking that tag is openclaw.
        "openclaw"

      String.starts_with?(name, "gbrain-runtime-") ->
        # Strip the `-prod` / `-staging` suffix we use for the
        # publish targets so `gbrain-runtime-openclaw-prod` still
        # resolves to the openclaw posture.
        name
        |> String.replace_prefix("gbrain-runtime-", "")
        |> String.replace_suffix("-prod", "")
        |> String.replace_suffix("-staging", "")

      true ->
        nil
    end
  end

  @doc """
  Apply the posture to a Docker `docker run` argv. Returns the args
  with `--cap-drop` / `--cap-add` / `--security-opt` flags
  interleaved in front of the image position.

  Read-only `/opt` is intent-marked in the posture struct but not
  enforced at the Docker `run` level — the image-side invariant
  from `docs/runbooks/harness-runtime-invariants.md` (image-baked
  code never written at runtime) carries the contract today. A
  follow-up can add a tmpfs-overlay or remount-ro pattern if we
  want kernel enforcement on dev.
  """
  @spec for_docker(posture()) :: [String.t()]
  def for_docker(%{cap_drop: drops, cap_add: adds, seccomp: seccomp}) do
    drop_flags = Enum.flat_map(drops, fn cap -> ["--cap-drop", cap] end)
    add_flags = Enum.flat_map(adds, fn cap -> ["--cap-add", cap] end)
    seccomp_flags = seccomp_docker_flags(seccomp)

    drop_flags ++ add_flags ++ seccomp_flags
  end

  # Docker applies its built-in default seccomp profile to every
  # container that doesn't ask for `--security-opt seccomp=...`.
  # We don't ship a custom-tightened profile (yet), so the
  # `:default` setting is a no-op at the CLI level — explicit
  # silence beats `seccomp=default.json` (which would require us to
  # ship the profile file or fight Docker's CLI default lookup
  # logic). The intent is captured in the posture struct for
  # documentation + future tightening.
  defp seccomp_docker_flags(:default), do: []
  defp seccomp_docker_flags({:profile, path}), do: ["--security-opt", "seccomp=#{path}"]

  @doc """
  Apply the posture to a Fly Machines API create-machine body. Today
  this is a **documented no-op** — Fly's machines API does not
  expose capability, seccomp, or read-only-mount fields. We return
  `body` unchanged and rely on:

    1. **Workload uid is non-root** (`gbrain`). Even with the full
       Fly cap set in the bounding set, the per-process effective
       set is empty for a non-root uid (kernel strips ambient +
       inheritable on setuid drop). Verified via `/proc/<pid>/status`
       on a live brain.
    2. **The image-side invariant** that `/opt/*` is image-baked
       and never written at runtime
       (`docs/runbooks/harness-runtime-invariants.md`).
    3. **Fly's own jailer + firecracker hardening**, which we don't
       configure.

  This is the layer that would change when Fly exposes a capability
  or seccomp knob (filed upstream; track in #253). The shape of
  this function then becomes "merge into `body["config"]["init"]`"
  or wherever Fly lands the field, and the existing posture
  definition for the runtime just works.

  Until then: we still call this function during the create-machine
  build so the call site exists for tests to pin against, and so a
  future PR adds the body merge without having to find every site
  that creates a Fly machine. The posture is captured in the spec
  even when unenforced.
  """
  @spec for_fly(map(), posture()) :: map()
  def for_fly(body, _posture) when is_map(body), do: body
end
