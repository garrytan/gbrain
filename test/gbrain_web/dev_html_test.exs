defmodule GBrainWeb.DevHTMLTest do
  use ExUnit.Case, async: true

  alias GBrainWeb.DevHTML

  describe "doc_group_order/1" do
    test "Top → 0 (codebase-onboarding docs first)" do
      assert DevHTML.doc_group_order({"Top", []}) == 0
    end

    test "Runbooks → 1 (operational stuff next)" do
      assert DevHTML.doc_group_order({"Runbooks", []}) == 1
    end

    test "Docs → 2" do
      assert DevHTML.doc_group_order({"Docs", []}) == 2
    end

    test "Plans → 3" do
      assert DevHTML.doc_group_order({"Plans", []}) == 3
    end

    test "anything else → 9 (sorts last)" do
      assert DevHTML.doc_group_order({"Misc", []}) == 9
      assert DevHTML.doc_group_order({"Whatever", []}) == 9
    end
  end
end
