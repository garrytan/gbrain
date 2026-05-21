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
    assert plan.description =~ "three-sentence point"

    assert plan.stripe.lookup_key == "plan_explorer_20000"
    assert plan.stripe.price_cents == 20000

    assert plan.docker.image =~ "gbrain-runtime-openclaw"

    assert plan.fly.size == "shared-cpu-2x"
    assert plan.fly.memory_mb == 4096
    assert plan.fly.volume_gb == 10
  end

  test "explorer is the launch tier with a sellable price" do
    ids = Plans.all() |> Enum.map(& &1.id)
    assert "explorer" in ids

    explorer = Plans.get("explorer")
    assert explorer.stripe.price_cents > 0
  end

  test "get/1 returns nil for unknown id" do
    assert Plans.get("nonexistent") == nil
  end

  test "default/0 returns the cheapest sellable tier (skips comp plans priced at 0)" do
    default = Plans.default()
    sellable = Plans.sellable()
    assert default.stripe.price_cents == hd(sellable).stripe.price_cents
    assert default.stripe.price_cents > 0
  end

  test "sellable/0 excludes the bring-your-own-key (price 0) tier" do
    sellable_ids = Plans.sellable() |> Enum.map(& &1.id)
    refute "bring-your-own-key" in sellable_ids
    assert "explorer" in sellable_ids
  end

  test "plans have rendered HTML bodies" do
    for plan <- Plans.all() do
      assert plan.body_html != "", "plan #{plan.id} has empty body_html"
      assert plan.body_html =~ "<", "plan #{plan.id} body_html has no HTML tags"
    end
  end

  describe "docker_image/1 — runtime-image override" do
    setup do
      prior = Application.get_env(:gbrain, :runtime_image_overrides, %{})
      on_exit(fn -> Application.put_env(:gbrain, :runtime_image_overrides, prior) end)
      :ok
    end

    test "returns the plan's image when no override is configured" do
      Application.put_env(:gbrain, :runtime_image_overrides, %{})

      plan = %{docker: %{image: "registry.fly.io/gbrain-runtime-openclaw:abc123"}}
      assert Plans.docker_image(plan) == "registry.fly.io/gbrain-runtime-openclaw:abc123"
    end

    test "swaps the image via :runtime_image_overrides (target-specific URL)" do
      Application.put_env(:gbrain, :runtime_image_overrides, %{
        "registry.fly.io/gbrain-runtime-openclaw:abc123" =>
          "registry.fly.io/gbrain-runtime-openclaw-prod:abc123"
      })

      plan = %{docker: %{image: "registry.fly.io/gbrain-runtime-openclaw:abc123"}}

      assert Plans.docker_image(plan) ==
               "registry.fly.io/gbrain-runtime-openclaw-prod:abc123"
    end

    test "non-matching image passes through unchanged" do
      Application.put_env(:gbrain, :runtime_image_overrides, %{"a" => "b"})

      plan = %{docker: %{image: "c"}}
      assert Plans.docker_image(plan) == "c"
    end
  end
end
