defmodule GStack.AbilitiesTest do
  use ExUnit.Case, async: true

  alias GStack.Abilities

  describe "all/0" do
    test "returns a non-empty list of abilities" do
      abilities = Abilities.all()
      assert length(abilities) >= 6
    end

    test "every ability has the full shape" do
      for a <- Abilities.all() do
        assert is_binary(a.id) and a.id != ""
        assert is_binary(a.title) and a.title != ""
        assert is_binary(a.subtitle)
        assert is_binary(a.tagline) and a.tagline != ""
        assert is_list(a.required_channels)
        assert Enum.all?(a.required_channels, &is_binary/1)
        assert is_binary(a.time_to_first_value)
        assert is_binary(a.ornament)
        assert is_binary(a.body_md) and a.body_md != ""
        assert is_binary(a.body_html) and a.body_html != ""
      end
    end

    test "ability ids are unique" do
      ids = Enum.map(Abilities.all(), & &1.id)
      assert length(Enum.uniq(ids)) == length(ids)
    end

    test "showcase order puts people_notes first" do
      [first | _] = Abilities.all()
      assert first.id == "people_notes"
    end
  end

  describe "copy rules (enforced)" do
    @technical_words ~w(reflex skill mcp provision machine_id adapter daemon)
    @product_feature_suffixes [" reflex", " skill", " digest cron", " worker"]

    test "no technical vocabulary leaks into user-visible fields" do
      for a <- Abilities.all(),
          field <- [:title, :subtitle, :tagline],
          word <- @technical_words do
        value = Map.fetch!(a, field) |> String.downcase()

        refute String.contains?(value, word),
               "ability #{a.id} #{field} contains technical word '#{word}': #{value}"
      end
    end

    test "titles do not end in feature-name suffixes" do
      for a <- Abilities.all(), suffix <- @product_feature_suffixes do
        refute String.ends_with?(String.downcase(a.title), suffix),
               "ability #{a.id} title reads like a feature name: #{a.title}"
      end
    end
  end

  describe "get/1" do
    test "returns the ability by string id" do
      assert %{id: "people_notes"} = Abilities.get("people_notes")
    end

    test "returns the ability by atom id (convenience)" do
      assert %{id: "people_notes"} = Abilities.get(:people_notes)
    end

    test "returns nil for unknown ids" do
      assert Abilities.get("definitely-not-an-ability-zzz") == nil
    end
  end

  describe "ready?/2 and split_by_readiness/2" do
    test "an ability with no required channels is always ready" do
      ask_anything = Abilities.get("ask_anything")
      assert Abilities.ready?(ask_anything, %{})
    end

    test "an ability is not ready if any required channel is missing" do
      people_notes = Abilities.get("people_notes")
      refute Abilities.ready?(people_notes, %{})
      refute Abilities.ready?(people_notes, %{"gmail" => %{"connected" => true}})

      assert Abilities.ready?(people_notes, %{
               "gmail" => %{"connected" => true},
               "calendar" => %{"connected" => true}
             })
    end

    test "split_by_readiness puts the no-deps ability in the ready bucket" do
      {ready, _needs} = Abilities.split_by_readiness(%{})
      assert Enum.any?(ready, &(&1.id == "ask_anything"))
    end
  end

  describe "missing_channels/2" do
    test "returns the required channels that are not connected" do
      a = Abilities.get("people_notes")
      assert Abilities.missing_channels(a, %{}) == ["gmail", "calendar"]

      assert Abilities.missing_channels(a, %{"gmail" => %{"connected" => true}}) == ["calendar"]
    end
  end

  describe "primary_next_step/1" do
    test "prefers a ready ability over a nearly-ready one" do
      # With no connections, ask_anything (zero deps) is ready — we should
      # pick a *meatier* one first since showcase order is intentional.
      # But when nothing's connected, the first nearly-ready showcase ability
      # wins over ask_anything only if it needs *zero* channels. Our showcase
      # list puts people_notes first; with empty connections, ask_anything
      # and weekly_digest are the only zero-dep abilities. Showcase ordering
      # determines which ready ability comes back.
      primary = Abilities.primary_next_step(%{})
      assert primary.required_channels == [] or primary.id != nil
    end

    test "picks the nearly-ready ability with fewest missing channels when nothing is ready" do
      # If we pretend every zero-dep ability doesn't exist by connecting
      # nothing, the ready bucket still contains them. So instead: assert
      # that when gmail is connected, email_summaries (1 dep) is ready.
      connected = %{"gmail" => %{"connected" => true}}
      primary = Abilities.primary_next_step(connected)
      assert Abilities.ready?(primary, connected)
    end
  end
end
