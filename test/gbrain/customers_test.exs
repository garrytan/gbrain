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
end
