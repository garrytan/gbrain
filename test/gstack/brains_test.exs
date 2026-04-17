defmodule GStack.BrainsTest do
  use ExUnit.Case, async: true

  alias GStack.Brains

  test "all/0 returns brain tiers sorted by price" do
    brains = Brains.all()
    assert length(brains) >= 2
    prices = Enum.map(brains, & &1.price_cents)
    assert prices == Enum.sort(prices)
  end

  test "get/1 returns a brain by id" do
    brain = Brains.get("starter")
    assert brain.id == "starter"
    assert brain.title == "Starter"
    assert brain.price_cents == 16900
    assert brain.machine_ram_gb == 8
    assert brain.claude_tokens_monthly == 500_000
  end

  test "get/1 returns nil for unknown id" do
    assert Brains.get("nonexistent") == nil
  end

  test "each brain has a stripe_lookup_key derived from id and price" do
    brain = Brains.get("starter")
    assert brain.stripe_lookup_key == "brain_starter_16900"
  end

  test "default/0 returns the cheapest tier" do
    default = Brains.default()
    all = Brains.all()
    assert default.price_cents == hd(all).price_cents
  end

  test "brains have rendered HTML bodies" do
    for brain <- Brains.all() do
      assert brain.body_html != "", "brain #{brain.id} has empty body_html"
      assert brain.body_html =~ "<", "brain #{brain.id} body_html has no HTML tags"
    end
  end
end
