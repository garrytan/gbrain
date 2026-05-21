defmodule GBrainWeb.Marketing.HomeHTMLTest do
  @moduledoc """
  Pure helpers in the home view: ability title resolution + the
  Roman-numeral utility for the plate-book gallery typography.
  """

  use ExUnit.Case, async: true

  alias GBrainWeb.Marketing.HomeHTML
  alias GBrain.Abilities

  describe "harness_title/1" do
    test "resolves a known ability id to its title" do
      case Abilities.all() do
        [%{id: id, title: title} | _] ->
          assert HomeHTML.harness_title(%{ability: id}) == title

        [] ->
          # No abilities compiled in — just verify the fallback works.
          assert HomeHTML.harness_title(%{ability: "anything"}) == "Your agent"
      end
    end

    test "falls back to 'Your agent' for an unknown ability id" do
      assert HomeHTML.harness_title(%{ability: "does-not-exist"}) == "Your agent"
    end

    test "falls back to 'Your agent' when ability is missing or non-binary" do
      assert HomeHTML.harness_title(%{}) == "Your agent"
      assert HomeHTML.harness_title(%{ability: nil}) == "Your agent"
      assert HomeHTML.harness_title("not a map") == "Your agent"
    end
  end

  describe "roman/1" do
    test "maps 1-12 to roman numerals" do
      assert HomeHTML.roman(1) == "I"
      assert HomeHTML.roman(2) == "II"
      assert HomeHTML.roman(3) == "III"
      assert HomeHTML.roman(4) == "IV"
      assert HomeHTML.roman(12) == "XII"
    end

    test "values past 12 fall back to the integer as a string" do
      assert HomeHTML.roman(13) == "13"
      assert HomeHTML.roman(100) == "100"
    end

    test "non-positive integers return empty" do
      assert HomeHTML.roman(0) == ""
      assert HomeHTML.roman(-1) == ""
    end

    test "non-integer inputs return empty" do
      assert HomeHTML.roman(nil) == ""
      assert HomeHTML.roman("II") == ""
      assert HomeHTML.roman(1.5) == ""
    end
  end
end
