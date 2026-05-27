defmodule GBrain.Infra.KernelPostureTest do
  use ExUnit.Case, async: true

  alias GBrain.Infra.KernelPosture

  describe "for_runtime!/1 — openclaw" do
    test ":openclaw atom and \"openclaw\" string both resolve to the same posture" do
      assert KernelPosture.for_runtime!(:openclaw) == KernelPosture.for_runtime!("openclaw")
    end

    test "drops ALL caps as the starting point" do
      assert %{cap_drop: ["ALL"]} = KernelPosture.for_runtime!(:openclaw)
    end

    test "re-adds exactly the minimum set discovered empirically (2026-05-27)" do
      # Pinned-by-name. Each cap here was added back because the
      # entrypoint / supervisord / postgres / openclaw daemon
      # failed without it under `docker run --cap-drop=ALL`.
      # Removing any of them WILL break boot or warm-restart.
      # See `lib/gbrain/infra/kernel_posture.ex` for the
      # per-cap rationale and
      # `docs/runbooks/harness-runtime-invariants.md` for the
      # diagnosis path when a cap turns out to be needed.
      assert %{cap_add: caps} = KernelPosture.for_runtime!(:openclaw)
      assert Enum.sort(caps) == ["CHOWN", "DAC_READ_SEARCH", "KILL", "SETGID", "SETUID"]
    end

    test "uses the Docker default seccomp profile" do
      # Not custom-tightening today; the default already blocks
      # ~44 syscalls (kexec_load, add_key, move_mount, …). A
      # custom profile is filed as a follow-up if/when there's
      # clear win.
      assert %{seccomp: :default} = KernelPosture.for_runtime!(:openclaw)
    end

    test "intent-marks /opt as read-only (image-side invariant carries it today)" do
      assert %{read_only_paths: ["/opt"]} = KernelPosture.for_runtime!(:openclaw)
    end
  end

  describe "for_runtime!/1 — unknown" do
    test "raises a useful error for an unknown runtime id" do
      assert_raise ArgumentError, ~r/no posture for "hermes"/, fn ->
        KernelPosture.for_runtime!("hermes")
      end
    end

    test "raises for nil rather than silently fall through" do
      # Better to fail provisioning loudly than ship a brain
      # with no kernel fence — a missing posture is a Sev1.
      assert_raise ArgumentError, fn ->
        KernelPosture.for_runtime!(nil)
      end
    end
  end

  describe "runtime_id_from_image/1" do
    test "extracts id from the namespaced registry tag" do
      assert "openclaw" =
               KernelPosture.runtime_id_from_image(
                 "registry.fly.io/gbrain-runtime-openclaw:latest"
               )
    end

    test "extracts id from a SHA-pinned registry tag" do
      assert "openclaw" =
               KernelPosture.runtime_id_from_image(
                 "registry.fly.io/gbrain-runtime-openclaw:c7ceecc7d8e1"
               )
    end

    test "drops the -prod suffix used for the production publish target" do
      assert "openclaw" =
               KernelPosture.runtime_id_from_image(
                 "registry.fly.io/gbrain-runtime-openclaw-prod:latest"
               )
    end

    test "drops the -staging suffix used for the staging publish target" do
      assert "openclaw" =
               KernelPosture.runtime_id_from_image(
                 "registry.fly.io/gbrain-runtime-openclaw-staging:latest"
               )
    end

    test "extracts id from a bare local dev tag" do
      assert "openclaw" = KernelPosture.runtime_id_from_image("gbrain-runtime-openclaw:dev")
    end

    test "maps the legacy single-runtime tag to openclaw" do
      # `gbrain-runtime:dev` predates the per-runtime naming
      # convention; the only thing baking that tag is the
      # openclaw runtime image, so it resolves to that posture.
      # Important for the dev path which still pins this tag.
      assert "openclaw" = KernelPosture.runtime_id_from_image("gbrain-runtime:dev")
    end

    test "nil returns nil (caller decides whether to fail)" do
      assert nil == KernelPosture.runtime_id_from_image(nil)
    end

    test "unknown image returns nil rather than guessing" do
      # If a future runtime PR lands without an `:<id>` clause
      # in `for_runtime!/1`, we want the create-machine path to
      # leave the kernel fence empty rather than silently apply
      # openclaw's set to a different runtime.
      assert nil == KernelPosture.runtime_id_from_image("nginx:latest")
      assert nil == KernelPosture.runtime_id_from_image("postgres:17")
    end
  end

  describe "for_docker/1" do
    test "emits --cap-drop and --cap-add flags in argv order" do
      flags = KernelPosture.for_docker(KernelPosture.for_runtime!(:openclaw))

      # Drops come first so the bounding set is empty before any
      # re-adds. Order matters: `--cap-add CHOWN --cap-drop ALL`
      # would still result in CHOWN being dropped by the
      # all-drop. Lock the order.
      assert Enum.take(flags, 2) == ["--cap-drop", "ALL"]

      # Every cap we added back appears as a `--cap-add <NAME>`
      # pair. Use pair-finder rather than positional indexing so
      # the test doesn't break when the seccomp flag list changes.
      pairs = flags |> Enum.chunk_every(2) |> Enum.into(%{}, fn [k, v] -> {k, v} end)

      add_pairs =
        flags
        |> Enum.chunk_every(2)
        |> Enum.filter(fn [k, _] -> k == "--cap-add" end)
        |> Enum.map(fn [_, v] -> v end)
        |> Enum.sort()

      assert add_pairs == ["CHOWN", "DAC_READ_SEARCH", "KILL", "SETGID", "SETUID"]
      assert pairs["--cap-drop"] == "ALL"
    end

    test "default seccomp emits NO --security-opt flag (Docker default applies implicitly)" do
      # `docker run` without a seccomp flag already uses the
      # built-in default profile. Passing `--security-opt
      # seccomp=default.json` would require shipping the profile
      # file ourselves, which is needless ceremony for a no-op.
      flags = KernelPosture.for_docker(KernelPosture.for_runtime!(:openclaw))
      refute "--security-opt" in flags
    end

    test "custom seccomp profile flows through as --security-opt" do
      # Future tightening path — when a hand-rolled profile JSON
      # exists, the posture flips to `{:profile, path}` and the
      # adapter emits the flag.
      custom = %{
        cap_drop: ["ALL"],
        cap_add: [],
        seccomp: {:profile, "/opt/seccomp/openclaw.json"},
        read_only_paths: [],
        rationale: "tightened"
      }

      flags = KernelPosture.for_docker(custom)
      assert "--security-opt" in flags
      assert "seccomp=/opt/seccomp/openclaw.json" in flags
    end
  end

  describe "for_fly/2 — documented no-op until Fly exposes the field" do
    test "leaves the create-machine body unchanged" do
      # Today's Fly Machines API has no cap/seccomp/readonly knob.
      # The function exists so a future PR adds the body merge in
      # one place without having to find every create-machine
      # call site. The contract: posture is captured in the spec
      # struct even when not enforced via the wire.
      body = %{"name" => "x", "config" => %{"image" => "y", "guest" => %{}}}
      posture = KernelPosture.for_runtime!(:openclaw)

      assert KernelPosture.for_fly(body, posture) == body
    end
  end
end
