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
    plan = Plans.get("explorer")
    assert plan.id == "explorer"
    assert plan.name == "Explorer"
    assert plan.description =~ "curious"

    assert plan.stripe.lookup_key == "plan_explorer_20000"
    assert plan.stripe.price_cents == 20000
    assert plan.stripe.was_price_cents == 30000

    assert plan.docker.image =~ "gbrain-runtime-openclaw"

    assert plan.fly.size == "shared-cpu-2x"
    assert plan.fly.memory_mb == 4096
    assert plan.fly.volume_gb == 10
  end

  test "all three launch tiers exist with sane prices" do
    ids = Plans.all() |> Enum.map(& &1.id)
    assert "explorer" in ids
    assert "researcher" in ids
    assert "savant" in ids

    explorer = Plans.get("explorer")
    researcher = Plans.get("researcher")
    savant = Plans.get("savant")

    # Sanity-check the ladder shape rather than the exact prices so a
    # price tweak doesn't fail this test, but a reversal would.
    assert explorer.stripe.price_cents < researcher.stripe.price_cents
    assert researcher.stripe.price_cents < savant.stripe.price_cents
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
