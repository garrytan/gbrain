defmodule GBrain.Inference.KeysUpstreamErrorTest do
  @moduledoc """
  Stamp/clear helpers for the BYOK upstream-error surface. These are
  the pieces the inference proxy calls on 4xx and 2xx from the
  provider; the workspace BYOK settings page reads the stamped fields.
  """
  use GBrain.DataCase, async: true
  import GBrain.TestHelpers

  alias GBrain.Inference.Anthropic.Key, as: AKey
  alias GBrain.Inference.Anthropic.Keys, as: Anthropic
  alias GBrain.Inference.Keys
  alias GBrain.Repo

  defp fresh_key(payor) do
    {:ok, key} =
      Anthropic.set_customer_key(payor, "sk-ant-test-stamp-AAAA", validator: fn _ -> :ok end)

    key
  end

  describe "stamp_upstream_error/2" do
    test "writes timestamp + truncated message onto the key row" do
      payor = user_fixture()
      _org = org_fixture(creator: payor)
      key = fresh_key(payor)

      assert :ok =
               Keys.stamp_upstream_error(
                 key,
                 "Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits."
               )

      reloaded = Repo.get(AKey, key.id)
      assert reloaded.last_upstream_error_at != nil
      assert reloaded.last_upstream_error_msg =~ "credit balance is too low"
    end

    test "truncates a very long message to 300 chars" do
      payor = user_fixture()
      _org = org_fixture(creator: payor)
      key = fresh_key(payor)

      long = String.duplicate("X", 500)
      assert :ok = Keys.stamp_upstream_error(key, long)

      reloaded = Repo.get(AKey, key.id)
      assert String.length(reloaded.last_upstream_error_msg) == 300
    end

    test "handles nil and non-string messages without raising" do
      payor = user_fixture()
      _org = org_fixture(creator: payor)
      key = fresh_key(payor)

      assert :ok = Keys.stamp_upstream_error(key, nil)
      assert :ok = Keys.stamp_upstream_error(key, %{some: "map"})
    end
  end

  describe "clear_upstream_error/1" do
    test "no-ops when the key has no stamp" do
      payor = user_fixture()
      _org = org_fixture(creator: payor)
      key = fresh_key(payor)
      assert is_nil(key.last_upstream_error_at)

      assert :ok = Keys.clear_upstream_error(key)
    end

    test "clears a previously-stamped key" do
      payor = user_fixture()
      _org = org_fixture(creator: payor)
      key = fresh_key(payor)

      :ok = Keys.stamp_upstream_error(key, "transient blip")
      stamped = Repo.get(AKey, key.id)
      assert stamped.last_upstream_error_at

      assert :ok = Keys.clear_upstream_error(stamped)
      cleared = Repo.get(AKey, key.id)
      assert is_nil(cleared.last_upstream_error_at)
      assert is_nil(cleared.last_upstream_error_msg)
    end
  end
end
