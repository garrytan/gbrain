defmodule Mix.Tasks.Gbrain.Gate.MintTest do
  # Covers the env-validation + TTL-parsing bails in `run/1`,
  # plus the parse_ttl!/unit_multiplier/read_phx_host! helpers
  # promoted to def @doc false so the body branches can be
  # exercised without a real targets/<t>/credentials.yml.enc.
  # The full happy path (JWT mint over a decrypted gate_secret)
  # still requires real creds; covered manually + at deploy time.
  use ExUnit.Case, async: false

  alias Mix.Tasks.Gbrain.Gate.Mint

  setup do
    prior = %{
      target: System.get_env("TARGET"),
      ttl: System.get_env("TTL"),
      label: System.get_env("LABEL")
    }

    on_exit(fn ->
      for {k, v} <- [{"TARGET", prior.target}, {"TTL", prior.ttl}, {"LABEL", prior.label}] do
        if v, do: System.put_env(k, v), else: System.delete_env(k)
      end
    end)

    :ok
  end

  describe "run/1" do
    test "missing TARGET → Mix.raise" do
      System.delete_env("TARGET")
      assert_raise Mix.Error, ~r/TARGET=/, fn -> Mint.run([]) end
    end

    test "empty TARGET (set to \"\") → Mix.raise" do
      System.put_env("TARGET", "")
      assert_raise Mix.Error, ~r/TARGET=/, fn -> Mint.run([]) end
    end

    test "missing TTL → Mix.raise (after TARGET resolved)" do
      System.put_env("TARGET", "staging")
      System.delete_env("TTL")
      assert_raise Mix.Error, ~r/TTL=/, fn -> Mint.run([]) end
    end

    test "missing LABEL → Mix.raise" do
      System.put_env("TARGET", "staging")
      System.put_env("TTL", "15m")
      System.delete_env("LABEL")
      assert_raise Mix.Error, ~r/LABEL=/, fn -> Mint.run([]) end
    end

    test "bad TTL shape → Mix.raise with format hint" do
      System.put_env("TARGET", "staging")
      System.put_env("TTL", "fifteen")
      System.put_env("LABEL", "test")

      assert_raise Mix.Error, ~r/Bad TTL.*15m.*1h.*300s/, fn -> Mint.run([]) end
    end
  end

  describe "parse_ttl!/1" do
    test "bare integer is treated as seconds" do
      assert Mint.parse_ttl!("300") == 300
      assert Mint.parse_ttl!("1") == 1
    end

    test "seconds suffix" do
      assert Mint.parse_ttl!("300s") == 300
      assert Mint.parse_ttl!("45s") == 45
    end

    test "minutes suffix" do
      assert Mint.parse_ttl!("15m") == 15 * 60
      assert Mint.parse_ttl!("1m") == 60
    end

    test "hours suffix" do
      assert Mint.parse_ttl!("1h") == 3600
      assert Mint.parse_ttl!("6h") == 6 * 3600
    end

    test "uppercase units accepted (regex is case-insensitive)" do
      assert Mint.parse_ttl!("30S") == 30
      assert Mint.parse_ttl!("15M") == 15 * 60
      assert Mint.parse_ttl!("2H") == 2 * 3600
    end

    test "leading/trailing whitespace trimmed" do
      assert Mint.parse_ttl!("  15m  ") == 15 * 60
      assert Mint.parse_ttl!("\t300s\n") == 300
    end

    test "internal whitespace between number and unit accepted" do
      assert Mint.parse_ttl!("15 m") == 15 * 60
      assert Mint.parse_ttl!("300 s") == 300
    end

    test "garbage input raises with hint" do
      assert_raise Mix.Error, ~r/Bad TTL.*15m.*1h.*300s/, fn ->
        Mint.parse_ttl!("fifteen")
      end

      assert_raise Mix.Error, ~r/Bad TTL/, fn -> Mint.parse_ttl!("") end
      assert_raise Mix.Error, ~r/Bad TTL/, fn -> Mint.parse_ttl!("15x") end
      assert_raise Mix.Error, ~r/Bad TTL/, fn -> Mint.parse_ttl!("-30s") end
      assert_raise Mix.Error, ~r/Bad TTL/, fn -> Mint.parse_ttl!("1.5h") end
    end
  end

  describe "unit_multiplier/1" do
    test "seconds = 1 (both cases)" do
      assert Mint.unit_multiplier("s") == 1
      assert Mint.unit_multiplier("S") == 1
    end

    test "minutes = 60 (both cases)" do
      assert Mint.unit_multiplier("m") == 60
      assert Mint.unit_multiplier("M") == 60
    end

    test "hours = 3600 (both cases)" do
      assert Mint.unit_multiplier("h") == 3600
      assert Mint.unit_multiplier("H") == 3600
    end
  end

  describe "read_phx_host!/1" do
    test "reads PHX_HOST from a real target's fly.toml" do
      # targets/staging/fly.toml is checked in and has
      # PHX_HOST = "gbrain.lol".
      assert Mint.read_phx_host!("staging") == "gbrain.lol"
    end

    test "reads PHX_HOST from production's fly.toml" do
      # Production target ships in-tree too.
      assert Mint.read_phx_host!("production") == "gbrain.io"
    end

    test "missing target dir → Mix.raise mentioning the missing path" do
      assert_raise Mix.Error, ~r/Missing.*targets\/no-such-target\/fly\.toml/, fn ->
        Mint.read_phx_host!("no-such-target")
      end
    end

    test "fly.toml with no PHX_HOST line → Mix.raise" do
      # Build a tiny throw-away target tree under targets/ so the
      # relative-path lookup the task does finds it. The cleanup
      # in on_exit removes the whole dir.
      target = "test-fixture-#{System.unique_integer([:positive])}"
      dir = Path.join(["targets", target])
      File.mkdir_p!(dir)
      File.write!(Path.join(dir, "fly.toml"), "app = \"whatever\"\n[env]\n  OTHER = \"x\"\n")
      on_exit(fn -> File.rm_rf!(dir) end)

      assert_raise Mix.Error, ~r/No PHX_HOST in/, fn ->
        Mint.read_phx_host!(target)
      end
    end

    test "fly.toml with PHX_HOST present → returns it (custom fixture)" do
      target = "test-fixture-#{System.unique_integer([:positive])}"
      dir = Path.join(["targets", target])
      File.mkdir_p!(dir)

      File.write!(
        Path.join(dir, "fly.toml"),
        "app = \"x\"\n[env]\n  PHX_HOST = \"example.test\"\n"
      )

      on_exit(fn -> File.rm_rf!(dir) end)

      assert Mint.read_phx_host!(target) == "example.test"
    end

    test "PHX_HOST line is matched anchored — commented lines are ignored" do
      target = "test-fixture-#{System.unique_integer([:positive])}"
      dir = Path.join(["targets", target])
      File.mkdir_p!(dir)

      # A comment that mentions PHX_HOST shouldn't match; only the
      # real `PHX_HOST = "…"` line does.
      File.write!(
        Path.join(dir, "fly.toml"),
        "# PHX_HOST = \"decoy.test\"\n[env]\n  PHX_HOST = \"real.test\"\n"
      )

      on_exit(fn -> File.rm_rf!(dir) end)

      assert Mint.read_phx_host!(target) == "real.test"
    end
  end
end
