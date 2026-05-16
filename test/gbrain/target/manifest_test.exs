defmodule GBrain.Target.ManifestTest do
  use ExUnit.Case, async: true

  alias GBrain.Target.Manifest

  @tmp_root "tmp/manifest_test"

  setup context do
    dir = Path.join(@tmp_root, to_string(context.test) |> String.replace(~r/\W+/, "_"))
    File.rm_rf!(dir)
    File.mkdir_p!(dir)
    on_exit(fn -> File.rm_rf!(dir) end)

    {:ok, dir: dir, opts: [base_dir: dir, env_fetcher: fn _ -> nil end]}
  end

  defp write_manifest(dir, target, content) do
    target_dir = Path.join(dir, target)
    File.mkdir_p!(target_dir)
    File.write!(Path.join(target_dir, "manifest.exs"), content)
  end

  describe "load!/2 with file source — gates list" do
    test "returns empty defaults when target is nil", %{opts: opts} do
      assert Manifest.load!(nil, opts) ==
               %{gates: [], waitlist_auto_approve: [], runtime_image_overrides: %{}}
    end

    test "returns empty defaults when manifest file doesn't exist", %{opts: opts} do
      assert Manifest.load!("nonexistent", opts) ==
               %{gates: [], waitlist_auto_approve: [], runtime_image_overrides: %{}}
    end

    test "returns the gates list when manifest declares one", %{dir: dir, opts: opts} do
      write_manifest(dir, "staging", "%{gates: []}")
      assert Manifest.load!("staging", opts).gates == []
    end

    test "returns gate atoms from a populated manifest", %{dir: dir, opts: opts} do
      write_manifest(dir, "staging", "%{gates: [:waitlist]}")
      opts = Keyword.put(opts, :known_gates, [:waitlist])
      assert Manifest.load!("staging", opts).gates == [:waitlist]
    end

    test "preserves declared order across multiple gates", %{dir: dir, opts: opts} do
      write_manifest(dir, "staging", "%{gates: [:wireguard_only, :waitlist]}")
      opts = Keyword.put(opts, :known_gates, [:waitlist, :wireguard_only])
      assert Manifest.load!("staging", opts).gates == [:wireguard_only, :waitlist]
    end

    test "accepts atom target", %{dir: dir, opts: opts} do
      write_manifest(dir, "staging", "%{gates: []}")
      assert Manifest.load!(:staging, opts).gates == []
    end
  end

  describe "load!/2 with file source — waitlist_auto_approve" do
    test "missing key defaults to []", %{dir: dir, opts: opts} do
      write_manifest(dir, "staging", "%{gates: []}")
      assert Manifest.load!("staging", opts).waitlist_auto_approve == []
    end

    test "returns the patterns list", %{dir: dir, opts: opts} do
      write_manifest(
        dir,
        "staging",
        ~s|%{gates: [], waitlist_auto_approve: ["*@overton.xyz", "foo@hotmail.co.uk"]}|
      )

      assert Manifest.load!("staging", opts).waitlist_auto_approve == [
               "*@overton.xyz",
               "foo@hotmail.co.uk"
             ]
    end

    test "preserves declared order", %{dir: dir, opts: opts} do
      write_manifest(dir, "staging", ~s|%{gates: [], waitlist_auto_approve: ["b@x", "a@y"]}|)
      assert Manifest.load!("staging", opts).waitlist_auto_approve == ["b@x", "a@y"]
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

    test "raises when the top-level term isn't a map", %{dir: dir, opts: opts} do
      write_manifest(dir, "staging", "[:waitlist]")

      assert_raise RuntimeError, ~r/top-level must be a map/, fn ->
        Manifest.load!("staging", opts)
      end
    end

    test "raises when :gates value isn't a list", %{dir: dir, opts: opts} do
      write_manifest(dir, "staging", "%{gates: :waitlist}")

      assert_raise RuntimeError, ~r/`:gates` must be a list/, fn ->
        Manifest.load!("staging", opts)
      end
    end

    test "raises when a gate entry isn't an atom", %{dir: dir, opts: opts} do
      write_manifest(dir, "staging", "%{gates: [\"waitlist\"]}")

      assert_raise RuntimeError, ~r/every gate entry must be an atom/, fn ->
        Manifest.load!("staging", opts)
      end
    end

    test "raises when :waitlist_auto_approve isn't a list", %{dir: dir, opts: opts} do
      write_manifest(dir, "staging", ~s|%{gates: [], waitlist_auto_approve: "*@x"}|)

      assert_raise RuntimeError, ~r/`:waitlist_auto_approve` must be a list/, fn ->
        Manifest.load!("staging", opts)
      end
    end

    test "raises when :waitlist_auto_approve has a non-string entry", %{dir: dir, opts: opts} do
      write_manifest(dir, "staging", ~s|%{gates: [], waitlist_auto_approve: [:atom_oops]}|)

      assert_raise RuntimeError, ~r/`:waitlist_auto_approve` entries must be strings/, fn ->
        Manifest.load!("staging", opts)
      end
    end

    test "raises on unknown top-level key (catches typos)", %{dir: dir, opts: opts} do
      write_manifest(dir, "staging", "%{gates: [], waitlst_auto_approve: []}")

      assert_raise RuntimeError, ~r/Unknown key/, fn ->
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
    test "wins over the on-disk gates list", %{dir: dir, opts: opts} do
      write_manifest(dir, "staging", "%{gates: []}")

      opts =
        opts
        |> Keyword.put(:env_fetcher, fn "GBRAIN_GATES" -> "waitlist" end)
        |> Keyword.put(:known_gates, [:waitlist])

      assert Manifest.load!("staging", opts).gates == [:waitlist]
    end

    test "applies even when no target is set", %{opts: opts} do
      opts =
        opts
        |> Keyword.put(:env_fetcher, fn "GBRAIN_GATES" -> "waitlist" end)
        |> Keyword.put(:known_gates, [:waitlist])

      assert Manifest.load!(nil, opts).gates == [:waitlist]
    end

    test "empty string explicitly clears any on-disk gates", %{dir: dir, opts: opts} do
      write_manifest(dir, "staging", "%{gates: [:waitlist]}")

      opts =
        opts
        |> Keyword.put(:env_fetcher, fn "GBRAIN_GATES" -> "" end)
        |> Keyword.put(:known_gates, [:waitlist])

      assert Manifest.load!("staging", opts).gates == []
    end

    test "does NOT affect other manifest keys (auto-approve)", %{dir: dir, opts: opts} do
      write_manifest(
        dir,
        "staging",
        ~s|%{gates: [:waitlist], waitlist_auto_approve: ["*@overton.xyz"]}|
      )

      opts =
        opts
        |> Keyword.put(:env_fetcher, fn "GBRAIN_GATES" -> "" end)
        |> Keyword.put(:known_gates, [:waitlist])

      result = Manifest.load!("staging", opts)
      assert result.gates == []
      assert result.waitlist_auto_approve == ["*@overton.xyz"]
    end

    test "comma-separated list yields multiple gates in order", %{opts: opts} do
      opts =
        opts
        |> Keyword.put(:env_fetcher, fn "GBRAIN_GATES" -> "wireguard_only,waitlist" end)
        |> Keyword.put(:known_gates, [:waitlist, :wireguard_only])

      assert Manifest.load!(nil, opts).gates == [:wireguard_only, :waitlist]
    end

    test "trims whitespace around csv items", %{opts: opts} do
      opts =
        opts
        |> Keyword.put(:env_fetcher, fn "GBRAIN_GATES" -> " waitlist , wireguard_only " end)
        |> Keyword.put(:known_gates, [:waitlist, :wireguard_only])

      assert Manifest.load!(nil, opts).gates == [:waitlist, :wireguard_only]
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
