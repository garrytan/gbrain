defmodule GBrainWeb.Billing.CheckoutHTMLTest do
  use ExUnit.Case, async: true

  alias GBrainWeb.Billing.CheckoutHTML

  describe "price_display/1" do
    test "renders whole dollars per month with $ prefix" do
      assert CheckoutHTML.price_display(30_000) == "$300/mo"
      assert CheckoutHTML.price_display(9_900) == "$99/mo"
    end

    test "thousands separators for 4+ digit prices" do
      assert CheckoutHTML.price_display(1_000_00) == "$1,000/mo"
      assert CheckoutHTML.price_display(123_456_00) == "$123,456/mo"
    end

    test "zero stays $0/mo (whole-dollar truncation)" do
      assert CheckoutHTML.price_display(0) == "$0/mo"
      assert CheckoutHTML.price_display(99) == "$0/mo"
    end
  end
end
