defmodule GBrain.CustomersTest do
  use GBrain.DataCase, async: true

  alias GBrain.Customers
  import GBrain.TestHelpers

  describe "ensure_for_user/2" do
    test "creates the row first time, returns existing on subsequent calls" do
      user = user_fixture()
      assert {:ok, c1} = Customers.ensure_for_user(user, "cus_abc")
      assert c1.user_id == user.id
      assert c1.stripe_customer_id == "cus_abc"

      assert {:ok, c2} = Customers.ensure_for_user(user, "cus_abc")
      assert c2.id == c1.id

      # Even if a different stripe id is passed, we don't change the
      # existing record — the first one wins.
      assert {:ok, c3} = Customers.ensure_for_user(user, "cus_should_not_replace")
      assert c3.id == c1.id
      assert c3.stripe_customer_id == "cus_abc"
    end

    test "get_for_user returns nil when no customer row exists" do
      user = user_fixture()
      assert Customers.get_for_user(user) == nil
    end
  end

  describe "inference_key/2" do
    test "returns :none when no key is on file" do
      {:ok, c} = Customers.ensure_for_user(user_fixture(), "cus_abc")
      assert Customers.inference_key(c, :anthropic) == :none
      assert Customers.inference_key(c, "anthropic") == :none
    end

    test "returns :none on a nil customer (caller may have no row)" do
      assert Customers.inference_key(nil, :anthropic) == :none
    end

    test "returns {:ok, key} when provider matches" do
      {:ok, c} = Customers.ensure_for_user(user_fixture(), "cus_abc")

      {:ok, c} =
        Customers.set_inference_key(c, "anthropic", "sk-ant-test-1234",
          validator: fn _, _ -> :ok end
        )

      assert {:ok, "sk-ant-test-1234"} = Customers.inference_key(c, :anthropic)
      assert {:ok, "sk-ant-test-1234"} = Customers.inference_key(c, "anthropic")
    end

    test "returns :none when stored provider doesn't match the request" do
      {:ok, c} = Customers.ensure_for_user(user_fixture(), "cus_abc")

      {:ok, c} =
        Customers.set_inference_key(c, "anthropic", "sk-ant-test", validator: fn _, _ -> :ok end)

      assert Customers.inference_key(c, :openai) == :none
    end
  end

  describe "set_inference_key/4" do
    test "rejects unknown providers" do
      {:ok, c} = Customers.ensure_for_user(user_fixture(), "cus_abc")

      assert {:error, {:unknown_provider, "claude"}} =
               Customers.set_inference_key(c, "claude", "sk-x", validator: fn _, _ -> :ok end)
    end

    test "rejects empty keys" do
      {:ok, c} = Customers.ensure_for_user(user_fixture(), "cus_abc")

      assert {:error, :empty_key} =
               Customers.set_inference_key(c, "anthropic", "   ", validator: fn _, _ -> :ok end)
    end

    test "doesn't persist if the validator rejects" do
      {:ok, c} = Customers.ensure_for_user(user_fixture(), "cus_abc")

      assert {:error, :invalid_key} =
               Customers.set_inference_key(c, "anthropic", "sk-bad",
                 validator: fn _, _ -> {:error, :invalid_key} end
               )

      assert Customers.inference_key(c, :anthropic) == :none
    end

    test "stamps hint + timestamp on success" do
      {:ok, c} = Customers.ensure_for_user(user_fixture(), "cus_abc")
      key = "sk-ant-this-is-a-long-key-tNxU"

      assert {:ok, c} =
               Customers.set_inference_key(c, "anthropic", key, validator: fn _, _ -> :ok end)

      assert c.inference_provider == "anthropic"
      assert c.inference_key_hint == "…tNxU"
      assert %DateTime{} = c.inference_key_added_at
    end

    test "replaces an existing key (rotation)" do
      {:ok, c} = Customers.ensure_for_user(user_fixture(), "cus_abc")

      {:ok, c} =
        Customers.set_inference_key(c, "anthropic", "sk-ant-old-AAAA",
          validator: fn _, _ -> :ok end
        )

      {:ok, c} =
        Customers.set_inference_key(c, "anthropic", "sk-ant-new-BBBB",
          validator: fn _, _ -> :ok end
        )

      assert {:ok, "sk-ant-new-BBBB"} = Customers.inference_key(c, :anthropic)
      assert c.inference_key_hint == "…BBBB"
    end

    test "can switch provider on the same customer" do
      {:ok, c} = Customers.ensure_for_user(user_fixture(), "cus_abc")

      {:ok, c} =
        Customers.set_inference_key(c, "anthropic", "sk-ant-AAAA", validator: fn _, _ -> :ok end)

      {:ok, c} =
        Customers.set_inference_key(c, "openai", "sk-proj-BBBB", validator: fn _, _ -> :ok end)

      assert Customers.inference_key(c, :anthropic) == :none
      assert {:ok, "sk-proj-BBBB"} = Customers.inference_key(c, :openai)
    end
  end

  describe "clear_inference_key/1" do
    test "wipes all four fields" do
      {:ok, c} = Customers.ensure_for_user(user_fixture(), "cus_abc")

      {:ok, c} =
        Customers.set_inference_key(c, "anthropic", "sk-ant-AAAA", validator: fn _, _ -> :ok end)

      {:ok, c} = Customers.clear_inference_key(c)

      assert c.inference_provider == nil
      assert c.inference_key_enc == nil
      assert c.inference_key_hint == nil
      assert c.inference_key_added_at == nil
      assert Customers.inference_key(c, :anthropic) == :none
    end
  end
end
