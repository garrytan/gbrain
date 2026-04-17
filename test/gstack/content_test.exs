defmodule GStack.ContentTest do
  use ExUnit.Case, async: true

  alias GStack.Content

  test "loads the privacy page at compile time" do
    privacy = Content.get("privacy")
    assert privacy
    assert privacy.title =~ "data"
    assert privacy.body_html =~ "Fly Machine"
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
