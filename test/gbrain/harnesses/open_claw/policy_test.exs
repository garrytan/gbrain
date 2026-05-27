defmodule GBrain.Harnesses.OpenClaw.PolicyTest do
  @moduledoc """
  Pins the shape of the openclaw tool-policy + sandbox defaults the
  mothership stamps into every brain's openclaw.json.

  Two angles:

    1. The value of the policy itself — operator-visible decisions
       (minimal profile, group adds, deny, elevated disabled, sandbox
       off) shouldn't drift silently.

    2. **The entrypoint's jq write matches `Policy.mothership_tool_policy/0`.**
       The on-disk file (`docker/runtimes/openclaw/entrypoint.sh`) and
       this module both encode the policy; they must stay in lockstep.
       Diff-by-grep here so an entrypoint change without a Policy
       change (or vice versa) fails the build before reaching staging.
  """

  use ExUnit.Case, async: true

  alias GBrain.Harnesses.OpenClaw.Policy

  @entrypoint_path "docker/runtimes/openclaw/entrypoint.sh"

  describe "mothership_tool_policy/0" do
    test "uses the minimal profile" do
      assert Policy.mothership_tool_policy()["profile"] == "minimal"
    end

    test "extends profile with the five group adds via alsoAllow" do
      assert Policy.mothership_tool_policy()["alsoAllow"] == [
               "group:fs",
               "group:web",
               "group:runtime",
               "group:sessions",
               "group:memory"
             ]
    end

    test "starts with an empty deny list (populated as we discover blocks)" do
      assert Policy.mothership_tool_policy()["deny"] == []
    end

    test "disables tools.elevated (sandbox-off makes it meaningless)" do
      assert get_in(Policy.mothership_tool_policy(), ["elevated", "enabled"]) == false
    end
  end

  describe "sandbox_defaults/0" do
    test "openclaw's inner sandbox is off (outer Fly machine IS our sandbox)" do
      assert Policy.sandbox_defaults() == %{"mode" => "off"}
    end
  end

  describe "lockstep with docker/runtimes/openclaw/entrypoint.sh" do
    setup do
      {:ok, entrypoint: File.read!(@entrypoint_path)}
    end

    test "entrypoint stamps tools.profile = \"minimal\"", %{entrypoint: text} do
      assert text =~ ~s("profile": "minimal")
    end

    test "entrypoint stamps the same alsoAllow list as Policy", %{entrypoint: text} do
      # The entrypoint encodes the list inline as a JSON array literal;
      # match the formatted string verbatim so any drift surfaces.
      expected_array =
        Policy.also_allow()
        |> Enum.map(&"\"#{&1}\"")
        |> Enum.join(", ")

      assert text =~ "\"alsoAllow\": [#{expected_array}]"
    end

    test "entrypoint disables tools.elevated", %{entrypoint: text} do
      assert text =~ ~s("elevated": {"enabled": false})
    end

    test "entrypoint sets agents.defaults.sandbox = {mode: off}", %{entrypoint: text} do
      assert text =~ ~s("sandbox": {"mode": "off"})
    end
  end
end
