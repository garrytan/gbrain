defmodule GBrain.ContentTest do
  use ExUnit.Case, async: true

  alias GBrain.Content

  test "loads the privacy page at compile time" do
    privacy = Content.get("privacy")
    assert privacy
    assert privacy.title == "Privacy"
    assert privacy.body_html =~ "dedicated compute"
  end

  test "loads the trust pages added with /trust/* routes" do
    for slug <- ~w(terms security) do
      page = Content.get(slug)
      assert page, "expected priv/content/#{slug}.md to load"
      assert page.title != ""
      assert page.body_html != ""
    end
  end

  test "get/1 accepts atom ids" do
    assert Content.get(:privacy) == Content.get("privacy")
  end

  test "get/1 returns nil for unknown ids" do
    assert Content.get("not_a_real_page") == nil
  end

  test "all/0 returns every loaded page" do
    assert Enum.any?(Content.all(), &(&1.id == "privacy"))
  end
end
