defmodule GBrainWeb.ErrorJSONTest do
  use GBrainWeb.ConnCase, async: true

  test "renders 404" do
    assert GBrainWeb.ErrorJSON.render("404.json", %{}) == %{errors: %{detail: "Not Found"}}
  end

  test "renders 500" do
    assert GBrainWeb.ErrorJSON.render("500.json", %{}) ==
             %{errors: %{detail: "Internal Server Error"}}
  end
end
