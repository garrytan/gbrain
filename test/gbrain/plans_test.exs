defmodule GBrain.PlansTest do
  use ExUnit.Case, async: true

  alias GBrain.Plans

  test "all/0 returns plan tiers sorted by price" do
    plans = Plans.all()
    assert length(plans) >= 1
    prices = Enum.map(plans, & &1.stripe.price_cents)
    assert prices == Enum.sort(prices)
  end

  test "get/1 returns a plan by id with nested adapter blocks" do
    plan = Plans.get("starter")
    assert plan.id == "starter"
    assert plan.name == "Starter"
    assert plan.description =~ "email"

    assert plan.stripe.lookup_key == "plan_starter_20000"
    assert plan.stripe.price_cents == 20000

    assert plan.docker.image =~ "gbrain-runtime-openclaw"

    assert plan.fly.size == "shared-cpu-1x"
    assert plan.fly.memory_mb == 6144
    assert plan.fly.volume_gb == 10
  end

  test "get/1 returns nil for unknown id" do
    assert Plans.get("nonexistent") == nil
  end

  test "default/0 returns the cheapest tier" do
    default = Plans.default()
    all = Plans.all()
    assert default.stripe.price_cents == hd(all).stripe.price_cents
  end

  test "plans have rendered HTML bodies" do
    for plan <- Plans.all() do
      assert plan.body_html != "", "plan #{plan.id} has empty body_html"
      assert plan.body_html =~ "<", "plan #{plan.id} body_html has no HTML tags"
    end
  end
end
