defmodule GBrain.Harnesses.AgentPresenceTest do
  use ExUnit.Case, async: true

  alias GBrain.Harnesses.AgentPresence

  describe "topic/1" do
    test "composes the canonical brain agent presence topic" do
      assert AgentPresence.topic(3) == "harnesses:3:agent"
      assert AgentPresence.topic(42) == "harnesses:42:agent"
    end

    test "topic format is locked — fixture for the openclaw plugin to match" do
      # If you change this, you must also update
      # packages/openclaw-mothership-link/src/topic.ts and re-run that
      # package's tests. Each side embeds the format independently;
      # this test pins the contract from the Elixir side.
      assert AgentPresence.topic(1) == "harnesses:1:agent"
    end
  end

  describe "harness_id_from_topic/1" do
    test "round-trips a brain id" do
      for id <- [1, 3, 42, 999_999] do
        assert {:ok, ^id} = id |> AgentPresence.topic() |> AgentPresence.harness_id_from_topic()
      end
    end

    test "rejects topics with the wrong shape" do
      assert :error = AgentPresence.harness_id_from_topic("harnesses:3")
      assert :error = AgentPresence.harness_id_from_topic("harnesses:3:machine")
      assert :error = AgentPresence.harness_id_from_topic("harnesses:3:agent:extra")
      assert :error = AgentPresence.harness_id_from_topic("not-our-shape")
      assert :error = AgentPresence.harness_id_from_topic("")
    end

    test "rejects non-integer brain ids" do
      assert :error = AgentPresence.harness_id_from_topic("harnesses:abc:agent")
      assert :error = AgentPresence.harness_id_from_topic("harnesses::agent")
      assert :error = AgentPresence.harness_id_from_topic("harnesses:3.14:agent")
      # Trailing junk after the integer — must not parse as a valid id.
      assert :error = AgentPresence.harness_id_from_topic("harnesses:3abc:agent")
    end

    test "rejects zero and negative ids — brain ids are positive integers" do
      assert :error = AgentPresence.harness_id_from_topic("harnesses:0:agent")
      assert :error = AgentPresence.harness_id_from_topic("harnesses:-1:agent")
    end

    test "rejects non-binary input" do
      assert :error = AgentPresence.harness_id_from_topic(nil)
      assert :error = AgentPresence.harness_id_from_topic(:atom)
      assert :error = AgentPresence.harness_id_from_topic(123)
    end
  end
end
