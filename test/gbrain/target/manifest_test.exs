defmodule GBrain.Target.ManifestTest do
  use ExUnit.Case, async: true

  alias GBrain.Target.Manifest

  @tmp_root "tmp/manifest_test"

  setup context do
    dir = Path.join(@tmp_root, to_string(context.test) |> String.replace(~r/\W+/, "_"))
    File.rm_rf!(dir)
    File.mkdir_p!(dir)
    on_exit(fn -> File.rm_rf!(dir) end)

    # Default opts: scoped tmp dir, env_fetcher returns nil unless a
    # test overrides it. Keeps tests hermetic against real env state.
    {:ok, dir: dir, opts: [base_dir: dir, env_fetcher: fn _ -> nil end]}
  end

  defp write_manifest(dir, target, content) do
    target_dir = Path.join(dir, target)
    File.mkdir_p!(target_dir)
    File.write!(Path.join(target_dir, "manifest.exs"), content)
  end

  describe "load!/2 with file source" do
    test "returns [] when target is nil", %{opts: opts} do
      assert Manifest.load!(nil, opts) == []
    end

    test "returns [] when manifest file doesn't exist", %{opts: opts} do
      assert Manifest.load!("nonexistent", opts) == []
    end

    test "returns [] when manifest declares an empty gates list", %{dir: dir, opts: opts} do
      write_manifest(dir, "staging", "%{gates: []}")
      assert Manifest.load!("staging", opts) == []
    end

    test "returns gate atoms from a populated manifest", %{dir: dir, opts: opts} do
      write_manifest(dir, "staging", "%{gates: [:waitlist]}")
      opts = Keyword.put(opts, :known_gates, [:waitlist])
      assert Manifest.load!("staging", opts) == [:waitlist]
    end

    test "preserves declared order across multiple gates", %{dir: dir, opts: opts} do
      write_manifest(dir, "staging", "%{gates: [:wireguard_only, :waitlist]}")
      opts = Keyword.put(opts, :known_gates, [:waitlist, :wireguard_only])
      assert Manifest.load!("staging", opts) == [:wireguard_only, :waitlist]
    end

    test "accepts atom target", %{dir: dir, opts: opts} do
      write_manifest(dir, "staging", "%{gates: []}")
      assert Manifest.load!(:staging, opts) == []
    end
  end

  describe "load!/2 validation" do
    test "raises with the typo'd name and the known list on unknown gate",
         %{dir: dir, opts: opts} do
      write_manifest(dir, "staging", "%{gates: [:waitlst]}")
      opts = Keyword.put(opts, :known_gates, [:waitlist])

      err =
        assert_raise RuntimeError, fn ->
          Manifest.load!("staging", opts)
        end

      assert err.message =~ "Unknown gate"
      assert err.message =~ ":waitlst"
      assert err.message =~ ":waitlist"
    end

    test "raises when the top-level term has no :gates key", %{dir: dir, opts: opts} do
      write_manifest(dir, "staging", "%{}")

      assert_raise RuntimeError, ~r/missing or malformed `:gates` key/s, fn ->
        Manifest.load!("staging", opts)
      end
    end

    test "raises when the top-level term isn't a map", %{dir: dir, opts: opts} do
      write_manifest(dir, "staging", "[:waitlist]")

      assert_raise RuntimeError, ~r/top-level must be a map/, fn ->
        Manifest.load!("staging", opts)
      end
    end

    test "raises when :gates value isn't a list", %{dir: dir, opts: opts} do
      write_manifest(dir, "staging", "%{gates: :waitlist}")

      assert_raise RuntimeError, ~r/missing or malformed `:gates` key/s, fn ->
        Manifest.load!("staging", opts)
      end
    end

    test "raises when a gate entry isn't an atom", %{dir: dir, opts: opts} do
      write_manifest(dir, "staging", "%{gates: [\"waitlist\"]}")

      assert_raise RuntimeError, ~r/every gate entry must be an atom/, fn ->
        Manifest.load!("staging", opts)
      end
    end

    test "raises with the file path on syntax error", %{dir: dir, opts: opts} do
      write_manifest(dir, "staging", "%{gates: [:waitlist")

      err =
        assert_raise RuntimeError, fn ->
          Manifest.load!("staging", opts)
        end

      assert err.message =~ "Failed to load target manifest"
      assert err.message =~ "manifest.exs"
    end
  end

  describe "GBRAIN_GATES env override" do
    test "wins over an on-disk manifest", %{dir: dir, opts: opts} do
      write_manifest(dir, "staging", "%{gates: []}")

      opts =
        opts
        |> Keyword.put(:env_fetcher, fn "GBRAIN_GATES" -> "waitlist" end)
        |> Keyword.put(:known_gates, [:waitlist])

      assert Manifest.load!("staging", opts) == [:waitlist]
    end

    test "applies even when no target is set", %{opts: opts} do
      opts =
        opts
        |> Keyword.put(:env_fetcher, fn "GBRAIN_GATES" -> "waitlist" end)
        |> Keyword.put(:known_gates, [:waitlist])

      assert Manifest.load!(nil, opts) == [:waitlist]
    end

    test "empty string explicitly clears any on-disk gates", %{dir: dir, opts: opts} do
      write_manifest(dir, "staging", "%{gates: [:waitlist]}")

      opts =
        opts
        |> Keyword.put(:env_fetcher, fn "GBRAIN_GATES" -> "" end)
        |> Keyword.put(:known_gates, [:waitlist])

      assert Manifest.load!("staging", opts) == []
    end

    test "comma-separated list yields multiple gates in order", %{opts: opts} do
      opts =
        opts
        |> Keyword.put(:env_fetcher, fn "GBRAIN_GATES" -> "wireguard_only,waitlist" end)
        |> Keyword.put(:known_gates, [:waitlist, :wireguard_only])

      assert Manifest.load!(nil, opts) == [:wireguard_only, :waitlist]
    end

    test "trims whitespace around csv items", %{opts: opts} do
      opts =
        opts
        |> Keyword.put(:env_fetcher, fn "GBRAIN_GATES" -> " waitlist , wireguard_only " end)
        |> Keyword.put(:known_gates, [:waitlist, :wireguard_only])

      assert Manifest.load!(nil, opts) == [:waitlist, :wireguard_only]
    end

    test "validates atoms from env var the same as from a file", %{opts: opts} do
      opts = Keyword.put(opts, :env_fetcher, fn "GBRAIN_GATES" -> "bogus" end)

      assert_raise RuntimeError, ~r/Unknown gate/s, fn ->
        Manifest.load!("staging", opts)
      end
    end
  end

  describe "known_gates/0" do
    test "is a list of atoms" do
      known = Manifest.known_gates()
      assert is_list(known)
      assert Enum.all?(known, &is_atom/1)
    end
  end
end
