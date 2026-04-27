defmodule GBrain.PlansTest do
  use ExUnit.Case, async: true

  alias GBrain.Plans

  test "all/0 returns plan tiers sorted by price" do
    plans = Plans.all()
    assert length(plans) >= 2
    prices = Enum.map(plans, & &1.price_cents)
    assert prices == Enum.sort(prices)
  end

  test "get/1 returns a plan by id" do
    plan = Plans.get("starter")
    assert plan.id == "starter"
    assert plan.title == "Starter"
    assert plan.price_cents == 16900
    assert plan.machine_ram_gb == 8
    assert plan.claude_tokens_monthly == 500_000
  end

  test "get/1 returns nil for unknown id" do
    assert Plans.get("nonexistent") == nil
  end

  test "each plan has a stripe_lookup_key derived from id and price" do
    plan = Plans.get("starter")
    assert plan.stripe_lookup_key == "plan_starter_16900"
  end

  test "default/0 returns the cheapest tier" do
    default = Plans.default()
    all = Plans.all()
    assert default.price_cents == hd(all).price_cents
  end

  test "plans have rendered HTML bodies" do
    for plan <- Plans.all() do
      assert plan.body_html != "", "plan #{plan.id} has empty body_html"
      assert plan.body_html =~ "<", "plan #{plan.id} body_html has no HTML tags"
    end
  end
end
