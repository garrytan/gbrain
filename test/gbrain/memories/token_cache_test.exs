defmodule GBrain.Memories.TokenCacheTest do
  @moduledoc """
  The cache itself is small and pure-ish, but every MCP frame from
  every connected agent hits it — getting the get/put/invalidate
  semantics wrong would either leak revoked tokens for an hour or
  re-do the OAuth round-trip on every call. Both are bad.
  """
  use ExUnit.Case, async: true

  alias GBrain.Memories.TokenCache

  defp unique_id, do: System.unique_integer([:positive])

  describe "get/put" do
    test "miss on unknown id" do
      assert TokenCache.get(unique_id()) == :miss
    end

    test "hit on a fresh entry" do
      id = unique_id()
      :ok = TokenCache.put(id, "tok-#{id}", 3600)
      assert {:ok, "tok-#{id}"} == TokenCache.get(id)
    end

    test "miss when the entry is past the safety margin" do
      id = unique_id()
      # expires_in below the 30s safety margin → effectively already
      # expired from the cache's perspective even though the upstream
      # token would still be valid.
      :ok = TokenCache.put(id, "stale", 20)
      assert TokenCache.get(id) == :miss
    end

    test "put overwrites" do
      id = unique_id()
      :ok = TokenCache.put(id, "old", 3600)
      :ok = TokenCache.put(id, "new", 3600)
      assert {:ok, "new"} == TokenCache.get(id)
    end
  end

  describe "invalidate" do
    test "drops the entry on hit" do
      id = unique_id()
      :ok = TokenCache.put(id, "tok", 3600)
      :ok = TokenCache.invalidate(id)
      assert TokenCache.get(id) == :miss
    end

    test "no-op on missing entry" do
      assert TokenCache.invalidate(unique_id()) == :ok
    end
  end
end
