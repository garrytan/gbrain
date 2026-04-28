defmodule GBrain.RateLimitTest do
  use ExUnit.Case, async: false

  alias GBrain.RateLimit

  setup do
    :ets.delete_all_objects(GBrain.RateLimit)
    :ok
  end

  describe "check/4" do
    test "allows calls under the limit" do
      for _ <- 1..5, do: assert(:ok = RateLimit.check(:test_bucket, "id-a", 10, 60))
    end

    test "rejects calls once the limit is exceeded" do
      for _ <- 1..3, do: assert(:ok = RateLimit.check(:test_bucket2, "id-b", 3, 60))

      assert {:error, {:rate_limited, retry_after}} =
               RateLimit.check(:test_bucket2, "id-b", 3, 60)

      assert retry_after >= 1
      assert retry_after <= 60
    end

    test "isolates counters by id" do
      for _ <- 1..3, do: assert(:ok = RateLimit.check(:iso, "a", 3, 60))
      assert {:error, _} = RateLimit.check(:iso, "a", 3, 60)
      assert :ok = RateLimit.check(:iso, "b", 3, 60)
    end

    test "isolates counters by bucket" do
      for _ <- 1..3, do: assert(:ok = RateLimit.check(:buck1, "x", 3, 60))
      assert {:error, _} = RateLimit.check(:buck1, "x", 3, 60)
      assert :ok = RateLimit.check(:buck2, "x", 3, 60)
    end
  end
end
