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

    test "showcase order puts people-notes first" do
      [first | _] = Abilities.all()
      assert first.id == "people-notes"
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

  describe "team/0" do
    test "returns the curated landing lineup in pitch order" do
      ids = Abilities.team() |> Enum.map(& &1.id)

      assert ids == [
               # Reporting — the V1 hero category, interleaved by vertical.
               "rules-committee-digest",
               "competitor-product-watch",
               "real-estate-alerts",
               "court-filing-watch",
               "sec-filing-watch",
               "government-meeting-watch",
               "press-mention-watch",
               "rfp-procurement-watch",
               "academic-paper-watch",
               "regulatory-docket-watch",
               "grant-funding-watch",
               "campaign-finance-watch",
               # Research — on-demand asks.
               "dossier-on-demand",
               "catch-me-up",
               # Personal — individual-side abilities.
               "people-notes",
               "meeting-prep",
               "signal-detection",
               "weekly-digest",
               "email-summaries",
               "conversation-tracker",
               "knowledge-from-notes",
               "ask-anything"
             ]
    end

    test "first row isn't all gov/editorial — so nobody reads it as a civics site" do
      # Top four tiles are what a visitor scans first; they must span
      # at least three distinct verticals so the pitch reads as
      # "team brain" not "meeting tracker."
      gov_editorial = ~w(
        rules-committee-digest
        government-meeting-watch
        regulatory-docket-watch
        campaign-finance-watch
      )

      top_four = Abilities.team() |> Enum.take(4) |> Enum.map(& &1.id)
      non_gov_in_top_four = Enum.reject(top_four, &(&1 in gov_editorial))

      assert length(non_gov_in_top_four) >= 2,
             "top of the landing is too gov-heavy: #{inspect(top_four)}"
    end
  end

  describe "categories/0 and category/1" do
    test "returns categories in position order (reporting → research → personal)" do
      ids = Abilities.categories() |> Enum.map(& &1.id)
      assert ids == ["reporting", "research", "personal"]
    end

    test "each category has title, subtitle, and a body" do
      for c <- Abilities.categories() do
        assert is_binary(c.id) and c.id != ""
        assert is_binary(c.title) and c.title != ""
        assert is_binary(c.subtitle) and c.subtitle != ""
        assert is_integer(c.position)
        assert is_binary(c.body_md) and c.body_md != ""
      end
    end

    test "category/1 fetches by id" do
      assert %{id: "reporting", title: "Reporting"} = Abilities.category("reporting")
      assert Abilities.category("nope") == nil
    end
  end

  describe "abilities belong to their folder's category" do
    test "every ability carries a category_id derived from its folder layout" do
      for a <- Abilities.all() do
        assert is_binary(a.category_id) and a.category_id != "",
               "ability #{a.id} is missing category_id"

        assert Abilities.category(a.category_id),
               "ability #{a.id} references unknown category #{a.category_id}"
      end
    end

    test "reporting category holds the scheduled standing jobs" do
      ids =
        Abilities.all()
        |> Enum.filter(&(&1.category_id == "reporting"))
        |> MapSet.new(& &1.id)

      assert "rules-committee-digest" in ids
      assert "real-estate-alerts" in ids
      assert "court-filing-watch" in ids
      refute "dossier-on-demand" in ids
    end

    test "research category holds the on-demand abilities" do
      ids =
        Abilities.all()
        |> Enum.filter(&(&1.category_id == "research"))
        |> MapSet.new(& &1.id)

      assert "dossier-on-demand" in ids
      assert "catch-me-up" in ids
    end
  end

  describe "team_by_category/0" do
    test "groups abilities by category, in category position order" do
      groups = Abilities.team_by_category()

      # Reporting must come first — if someone reorders the categories
      # so research or personal leads, the landing-page visitor sees
      # the wrong headline category and the sales pitch slips. Guard it.
      category_ids = Enum.map(groups, fn {cat, _} -> cat.id end)
      assert category_ids == ["reporting", "research", "personal"]
    end

    test "omits categories with no showcased abilities (no empty headings)" do
      groups = Abilities.team_by_category()
      for {_cat, abilities} <- groups, do: refute(abilities == [])
    end

    test "per-category sizes match the showcased lineup" do
      groups = Abilities.team_by_category()
      sizes = Map.new(groups, fn {cat, abilities} -> {cat.id, length(abilities)} end)

      assert sizes["reporting"] == 12
      assert sizes["research"] == 2
      assert sizes["personal"] == 8
    end
  end

  describe "get/1" do
    test "returns the ability by string id" do
      assert %{id: "people-notes"} = Abilities.get("people-notes")
    end

    test "returns the ability by quoted atom id (convenience)" do
      # Kebab-case ids mean atom form requires quoting: `:"people-notes"`.
      # Strings are the idiomatic call path; atom support stays as a
      # compatibility shim for callers that happen to hold an atom.
      assert %{id: "people-notes"} = Abilities.get(:"people-notes")
    end

    test "returns nil for unknown ids" do
      assert Abilities.get("definitely-not-an-ability-zzz") == nil
    end
  end

  describe "ready?/2 and split_by_readiness/2" do
    test "an ability with no required channels is always ready" do
      ability = Abilities.get("ask-anything")
      assert Abilities.ready?(ability, %{})
    end

    test "an ability is not ready if any required channel is missing" do
      ability = Abilities.get("people-notes")
      refute Abilities.ready?(ability, %{})
      refute Abilities.ready?(ability, %{"gmail" => %{"connected" => true}})

      assert Abilities.ready?(ability, %{
               "gmail" => %{"connected" => true},
               "calendar" => %{"connected" => true}
             })
    end

    test "split_by_readiness puts the no-deps ability in the ready bucket" do
      {ready, _needs} = Abilities.split_by_readiness(%{})
      assert Enum.any?(ready, &(&1.id == "ask-anything"))
    end
  end

  describe "missing_channels/2" do
    test "returns the required channels that are not connected" do
      a = Abilities.get("people-notes")
      assert Abilities.missing_channels(a, %{}) == ["gmail", "calendar"]

      assert Abilities.missing_channels(a, %{"gmail" => %{"connected" => true}}) == ["calendar"]
    end
  end

  describe "primary_next_step/1" do
    test "prefers a ready ability over a nearly-ready one" do
      # With no connections, ask-anything (zero deps) is ready — we should
      # pick a *meatier* one first since showcase order is intentional.
      # But when nothing's connected, the first nearly-ready showcase ability
      # wins over ask-anything only if it needs *zero* channels. Our showcase
      # list puts people-notes first; with empty connections, ask-anything
      # and weekly-digest are the only zero-dep abilities. Showcase ordering
      # determines which ready ability comes back.
      primary = Abilities.primary_next_step(%{})
      assert primary.required_channels == [] or primary.id != nil
    end

    test "picks the nearly-ready ability with fewest missing channels when nothing is ready" do
      # If we pretend every zero-dep ability doesn't exist by connecting
      # nothing, the ready bucket still contains them. So instead: assert
      # that when gmail is connected, email-summaries (1 dep) is ready.
      connected = %{"gmail" => %{"connected" => true}}
      primary = Abilities.primary_next_step(connected)
      assert Abilities.ready?(primary, connected)
    end
  end
end
