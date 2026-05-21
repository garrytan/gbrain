require "test_helper"

class ContentAtomMinerServiceTest < ActiveSupport::TestCase
  uses_factory_llm_stubs!

  setup do
    @post = posts(:published_post)
    # Set up outline and research_context with representative data
    @post.update_columns(
      outline: {
        "hook" => "The wealth tax will destroy California",
        "screenshottable_lines" => [
          "Every European country that tried this repealed it within a decade",
          "The point isn't revenue — it's punishment"
        ],
        "sounds_like_garry" => [
          {
            "voice_trait" => "cross_domain_connection",
            "element" => "This is the French wealth tax all over again — and France repealed it because it failed",
            "score" => 89,
            "location_hint" => "opening"
          },
          {
            "voice_trait" => "specific_numbers",
            "element" => "They want to tax unrealized gains on illiquid assets — that's insane",
            "score" => 78,
            "location_hint" => "middle"
          },
          {
            "voice_trait" => "low_score_element",
            "element" => "California should think carefully about this",
            "score" => 30,
            "location_hint" => "closing"
          }
        ],
        "article_type" => "policy_argument"
      }.to_json.then { |j| JSON.parse(j) },
      research_context: {
        "evidence_inventory" => [
          { "fact" => "$6.5B/yr in forced liquidation of productive assets", "source" => "Tax Foundation", "type" => "statistic" },
          { "fact" => "4 out of 5 European countries repealed their wealth taxes", "source" => "OECD data", "type" => "statistic" },
          { "fact" => "France repealed its wealth tax in 2017", "source" => "Reuters", "type" => "policy" },
          { "fact" => "AB-259 introduced in Sacramento", "source" => "CA Legislature", "type" => "event" },
          { "fact" => "Larry Page (est $130B) would owe $1.3B annually", "source" => "Forbes estimate", "type" => "named_person" }
        ],
        "key_facts" => [
          "Every European country that tried wealth taxes eventually repealed them",
          "California's proposal targets unrealized gains"
        ],
        "prior_takes" => [
          { "topic" => "wealth tax", "position" => "strongly against", "quote" => "This kills the golden goose" }
        ]
      }.to_json.then { |j| JSON.parse(j) }
    )
  end

  # ─── Basic extraction ─────────────────────────────────────────

  test "mine! extracts atoms from all sources" do
    service = ContentAtomMinerService.new(@post)
    atoms = service.mine!

    types = atoms.map { |a| a[:type] }.uniq
    assert_includes types, "stat"
    assert_includes types, "banger_take"
    assert_includes types, "screenshottable"
    assert_includes types, "news_fact"
    assert_includes types, "named_person"
    assert_includes types, "link_card"
  end

  test "mine! assigns unique IDs to all atoms" do
    service = ContentAtomMinerService.new(@post)
    atoms = service.mine!

    ids = atoms.map { |a| a[:id] }
    assert_equal ids.uniq.length, ids.length, "All atom IDs should be unique"
    assert ids.all? { |id| id.start_with?("atom_") }
  end

  test "mine! assigns virality scores to all atoms" do
    service = ContentAtomMinerService.new(@post)
    atoms = service.mine!

    atoms.each do |a|
      assert a[:virality_score].present?, "Atom #{a[:id]} missing virality_score"
      assert a[:virality_score].between?(0, 100), "Score out of range: #{a[:virality_score]}"
    end
  end

  test "mine! returns atoms sorted by virality_score descending" do
    service = ContentAtomMinerService.new(@post)
    atoms = service.mine!

    scores = atoms.map { |a| a[:virality_score] }
    assert_equal scores, scores.sort.reverse, "Atoms should be sorted by score descending"
  end

  # ─── Stats extraction ─────────────────────────────────────────

  test "extract_stats pulls statistic-type evidence" do
    service = ContentAtomMinerService.new(@post)
    atoms = service.mine!

    stats = atoms.select { |a| a[:type] == "stat" }
    assert_equal 2, stats.length
    assert stats.any? { |s| s[:content].include?("$6.5B") }
    assert stats.any? { |s| s[:content].include?("4 out of 5") }
  end

  # ─── Banger takes extraction ──────────────────────────────────

  test "extract_banger_takes filters by score >= 75" do
    service = ContentAtomMinerService.new(@post)
    atoms = service.mine!

    takes = atoms.select { |a| a[:type] == "banger_take" }
    # Should include score 89 and 78, but not 30
    assert_equal 2, takes.length
    assert takes.any? { |t| t[:content].include?("French wealth tax") }
    assert takes.any? { |t| t[:content].include?("unrealized gains") }
    refute takes.any? { |t| t[:content].include?("think carefully") }
  end

  test "banger_take source_label includes score" do
    service = ContentAtomMinerService.new(@post)
    atoms = service.mine!

    take = atoms.find { |a| a[:type] == "banger_take" && a[:content].include?("French") }
    assert_includes take[:source_label], "score 89"
  end

  # ─── Screenshottable lines ────────────────────────────────────

  test "extract_screenshottables gets all lines" do
    service = ContentAtomMinerService.new(@post)
    atoms = service.mine!

    lines = atoms.select { |a| a[:type] == "screenshottable" }
    assert_equal 2, lines.length
    assert lines.any? { |l| l[:content].include?("European country") }
  end

  # ─── News facts extraction ───────────────────────────────────

  test "extract_news_facts pulls policy/event/mechanism types" do
    service = ContentAtomMinerService.new(@post)
    atoms = service.mine!

    facts = atoms.select { |a| a[:type] == "news_fact" }
    assert_equal 2, facts.length  # policy + event
    assert facts.any? { |f| f[:content].include?("France repealed") }
    assert facts.any? { |f| f[:content].include?("AB-259") }
  end

  # ─── Named persons extraction ─────────────────────────────────

  test "extract_named_persons pulls named_person evidence" do
    service = ContentAtomMinerService.new(@post)
    atoms = service.mine!

    persons = atoms.select { |a| a[:type] == "named_person" }
    assert_equal 1, persons.length
    assert_includes persons.first[:content], "Larry Page"
  end

  # ─── Link card ────────────────────────────────────────────────

  test "link_card atom is always present" do
    service = ContentAtomMinerService.new(@post)
    atoms = service.mine!

    card = atoms.find { |a| a[:type] == "link_card" }
    assert card.present?
    assert_includes card[:content], "#{AppConstants.site_base_url}/posts/"
  end

  # ─── Quote tweets extraction ──────────────────────────────────

  test "extract_quote_tweets from bundle tweet sources" do
    # Create a root source for the bundle
    root_source = ContentSource.create!(
      source_type: "tweet",
      source_url: "https://x.com/garrytan/status/#{SecureRandom.hex(6)}"
    )
    bundle = ContentBundle.create!(
      root_content_source: root_source,
      bundle_type: "single"
    )
    tweet_source = ContentSource.create!(
      source_type: "tweet",
      source_url: "https://x.com/sfstandard/status/#{SecureRandom.hex(6)}",
      title: "SF housing at all-time high",
      generated_summary: "Housing costs reach all-time high in SF",
      metadata: {
        "tweet_id" => "12345",
        "author_username" => "sfstandard",
        "metrics" => { "like_count" => 4200 }
      }
    )
    ContentBundleItem.create!(
      content_bundle: bundle,
      content_source: tweet_source,
      role: "quoted",
      position: 0
    )
    @post.update_columns(content_bundle_id: bundle.id)

    service = ContentAtomMinerService.new(@post.reload)
    atoms = service.mine!(posting_mode: "manual")

    qt = atoms.select { |a| a[:type] == "quote_tweet" }
    assert_equal 1, qt.length
    assert_equal "sfstandard", qt.first[:quote_author]
    assert_includes qt.first[:quote_tweet_url], "status/12345"
    assert_includes qt.first[:source_label], "4.2K likes"
  end

  # ─── Image atoms extraction ──────────────────────────────────

  test "extract_images from bundle content media" do
    root_source = ContentSource.create!(
      source_type: "article",
      source_url: "https://example.com/article-images-#{SecureRandom.hex(4)}"
    )
    bundle = ContentBundle.create!(
      root_content_source: root_source,
      bundle_type: "single"
    )
    source = root_source
    ContentBundleItem.create!(
      content_bundle: bundle,
      content_source: source,
      role: "root",
      position: 0
    )
    cm = ContentMedia.create!(
      content_source: source,
      media_type: "photo",
      visual_description: "Chart showing housing costs over time",
      s3_key: "test/chart.jpg"
    )
    @post.update_columns(content_bundle_id: bundle.id)

    service = ContentAtomMinerService.new(@post.reload)
    atoms = service.mine!

    images = atoms.select { |a| a[:type] == "image" }
    assert_equal 1, images.length
    assert_equal cm.id, images.first[:media_id]
    assert_includes images.first[:content], "housing costs"
  end

  # ─── Verbatim quotes extraction ──────────────────────────────

  test "extract_verbatim_quotes from article summaries" do
    source = ContentSource.create!(
      source_type: "article",
      source_url: "https://example.com/article-verbatim-#{SecureRandom.hex(4)}",
      generated_summary: "The article discusses policy. {{verbatim:This is economic vandalism — Governor Smith}} It goes on to say more."
    )
    bundle = ContentBundle.create!(
      root_content_source: source,
      bundle_type: "single"
    )
    ContentBundleItem.create!(
      content_bundle: bundle,
      content_source: source,
      role: "root",
      position: 0
    )
    @post.update_columns(content_bundle_id: bundle.id)

    service = ContentAtomMinerService.new(@post.reload)
    atoms = service.mine!

    quotes = atoms.select { |a| a[:type] == "verbatim_quote" }
    assert_equal 1, quotes.length
    assert_includes quotes.first[:content], "economic vandalism"
  end

  # ─── Edge cases ──────────────────────────────────────────────

  test "mine! works with empty outline and research" do
    @post.update_columns(outline: {}, research_context: {})

    service = ContentAtomMinerService.new(@post.reload)
    atoms = service.mine!

    # Should still have at least the link_card
    assert atoms.any? { |a| a[:type] == "link_card" }
  end

  test "mine! works with nil outline and research" do
    @post.update_columns(outline: nil, research_context: nil)

    service = ContentAtomMinerService.new(@post.reload)
    atoms = service.mine!

    assert atoms.any? { |a| a[:type] == "link_card" }
  end

  test "mine! works with no bundle" do
    @post.update_columns(content_bundle_id: nil)

    service = ContentAtomMinerService.new(@post.reload)
    atoms = service.mine!

    # Should still get text atoms from outline/research
    assert atoms.any? { |a| a[:type] == "stat" }
    assert atoms.any? { |a| a[:type] == "link_card" }
    # But no media or tweet atoms
    assert_empty atoms.select { |a| a[:type] == "image" }
    assert_empty atoms.select { |a| a[:type] == "quote_tweet" }
  end

  # ─── Ranking ─────────────────────────────────────────────────

  test "heuristic scoring gives banger_take highest base score" do
    @post.update_columns(outline: {}, research_context: {})

    service = ContentAtomMinerService.new(@post.reload)
    # With <= 3 atoms, uses heuristic scoring
    atoms = service.mine!

    # link_card is always present, and with empty data that's all we get
    card = atoms.find { |a| a[:type] == "link_card" }
    assert_equal 40, card[:virality_score]
  end

  test "LLM ranking falls back to heuristic on error" do
    # Stub the LLM to raise an error
    AnthropicAdapter.any_instance.stubs(:chat).raises(StandardError.new("API down"))

    service = ContentAtomMinerService.new(@post)
    atoms = service.mine!

    # Should still have scores (from heuristic fallback)
    atoms.each do |a|
      assert a[:virality_score].present?
    end
  end

  # ─── Experimental ideas extraction ──────────────────────────

  test "extract_experimental_ideas pulls from outline" do
    @post.update_columns(
      outline: @post.outline.merge(
        "experimental_ideas" => [
          "Apply charter city model to California's housing crisis",
          "What if we funded transit like we fund highways?"
        ]
      ).to_json.then { |j| JSON.parse(j) }
    )

    service = ContentAtomMinerService.new(@post.reload)
    atoms = service.mine!

    ideas = atoms.select { |a| a[:type] == "experimental_idea" }
    assert_equal 2, ideas.length
    assert ideas.any? { |i| i[:content].include?("charter city") }
    assert ideas.any? { |i| i[:content].include?("transit") }
    assert_equal "experimental_ideas · wild card", ideas.first[:source_label]
  end

  test "extract_experimental_ideas returns empty when no ideas" do
    service = ContentAtomMinerService.new(@post)
    atoms = service.mine!

    ideas = atoms.select { |a| a[:type] == "experimental_idea" }
    assert_empty ideas
  end

  # ─── Key points extraction ─────────────────────────────────

  test "extract_key_points from outline sections" do
    @post.update_columns(
      outline: @post.outline.merge(
        "sections" => [
          {
            "header" => "The Problem",
            "theme" => "California Tax Policy",
            "key_points" => [
              "Wealth tax targets unrealized gains",
              "No similar tax exists in any US state"
            ]
          },
          {
            "header" => "European Precedent",
            "theme" => "International Comparison",
            "key_points" => [
              "France repealed wealth tax in 2017"
            ]
          }
        ]
      ).to_json.then { |j| JSON.parse(j) }
    )

    service = ContentAtomMinerService.new(@post.reload)
    atoms = service.mine!

    points = atoms.select { |a| a[:type] == "key_point" }
    assert_equal 3, points.length
    assert points.any? { |p| p[:content].include?("unrealized gains") }
    assert points.any? { |p| p[:content].include?("France repealed") }
    assert_includes points.first[:source_label], "outline"
  end

  test "extract_key_points returns empty when no sections" do
    @post.update_columns(outline: { "hook" => "test" }.to_json.then { |j| JSON.parse(j) })

    service = ContentAtomMinerService.new(@post.reload)
    atoms = service.mine!

    points = atoms.select { |a| a[:type] == "key_point" }
    assert_empty points
  end

  # ─── build_atom_content ─────────────────────────────────────

  test "build_atom_content combines fact, context, and detail" do
    service = ContentAtomMinerService.new(@post)

    result = service.send(:build_atom_content,
      "$6.5B/yr in forced liquidation",
      context: "Under ACA-11 wealth tax proposal",
      detail: "Applies to worldwide net worth above $1B"
    )

    assert_includes result, "$6.5B/yr in forced liquidation"
    assert_includes result, "Applies to worldwide net worth above $1B"
    assert_includes result, "Under ACA-11 wealth tax proposal"
    assert result.end_with?(".")
  end

  test "build_atom_content handles fact-only" do
    service = ContentAtomMinerService.new(@post)

    result = service.send(:build_atom_content, "A simple fact.")

    assert_equal "A simple fact.", result
  end

  test "build_atom_content strips trailing periods before joining" do
    service = ContentAtomMinerService.new(@post)

    result = service.send(:build_atom_content,
      "Fact one.",
      detail: "Detail two."
    )

    # Should be "Fact one. Detail two." not "Fact one.. Detail two.."
    refute_includes result, ".."
    assert result.end_with?(".")
  end

  test "build_atom_content deduplicates when context equals fact" do
    service = ContentAtomMinerService.new(@post)

    result = service.send(:build_atom_content,
      "Same content",
      context: "Same content"
    )

    # Should not repeat the same text
    assert_equal "Same content.", result
  end

  test "build_atom_content truncates to 2000 chars" do
    service = ContentAtomMinerService.new(@post)
    long_fact = "A" * 2500

    result = service.send(:build_atom_content, long_fact)

    assert result.length <= 2000
  end

  # ─── Stats use build_atom_content with context/detail ────────

  test "extract_stats incorporates context and detail fields" do
    @post.update_columns(
      research_context: {
        "evidence_inventory" => [
          {
            "fact" => "$6.5B/yr forced liquidation",
            "source" => "Tax Foundation",
            "type" => "statistic",
            "context" => "Under ACA-11 wealth tax proposal",
            "detail" => "Applies to worldwide net worth above $1B"
          }
        ]
      }.to_json.then { |j| JSON.parse(j) }
    )

    service = ContentAtomMinerService.new(@post.reload)
    atoms = service.mine!

    stat = atoms.find { |a| a[:type] == "stat" }
    assert_includes stat[:content], "$6.5B/yr forced liquidation"
    assert_includes stat[:content], "Under ACA-11"
    assert_includes stat[:content], "worldwide net worth"
  end

  # ─── Heuristic scores for new types ────────────────────────

  test "heuristic_score returns expected values for new types" do
    service = ContentAtomMinerService.new(@post)

    assert_equal 78, service.send(:heuristic_score, { type: "experimental_idea" })
    assert_equal 65, service.send(:heuristic_score, { type: "key_point" })
  end

  # ─── Image heuristic scoring ────────────────────────────────

  test "image_heuristic_score: bare image gets base score 55" do
    service = ContentAtomMinerService.new(@post)
    atom = { type: "image", content: "photo", source_label: "content_media · photo" }
    assert_equal 55, service.send(:image_heuristic_score, atom)
  end

  test "image_heuristic_score: chart with OCR text scores highest" do
    service = ContentAtomMinerService.new(@post)
    atom = {
      type: "image",
      content: "Detailed bar chart showing California housing costs over time with annotations showing yearly percentage changes and projected trend lines through 2030\nFrom: SF Standard\nText in image: Housing costs rose 45% since 2020",
      source_label: "content_media · photo"
    }
    # 55 base + 20 (OCR) + 10 (desc > 100 chars) = 85
    assert_equal 85, service.send(:image_heuristic_score, atom)
  end

  test "image_heuristic_score: rich description without OCR scores mid-range" do
    service = ContentAtomMinerService.new(@post)
    atom = {
      type: "image",
      content: "A detailed photograph showing the San Francisco skyline with construction cranes visible across the downtown area indicating active development",
      source_label: "content_media · photo"
    }
    # 55 base + 10 (desc > 100 chars) = 65
    assert_equal 65, service.send(:image_heuristic_score, atom)
  end

  test "image_heuristic_score: short description scores 60" do
    service = ContentAtomMinerService.new(@post)
    atom = {
      type: "image",
      content: "A photograph of downtown San Francisco with visible cranes",
      source_label: "content_media · photo"
    }
    # 55 base + 5 (desc > 50 chars) = 60
    assert_equal 60, service.send(:image_heuristic_score, atom)
  end

  test "image_heuristic_score: pdf_chart media type gets bonus" do
    service = ContentAtomMinerService.new(@post)
    atom = {
      type: "image",
      content: "Tax revenue chart\nText in image: $6.5B projected",
      source_label: "content_media · pdf_chart"
    }
    # 55 base + 20 (OCR) + 10 (pdf_chart) = 85
    assert_equal 85, service.send(:image_heuristic_score, atom)
  end

  test "image_heuristic_score: charts score higher than bare photos" do
    service = ContentAtomMinerService.new(@post)
    bare = { type: "image", content: "photo", source_label: "content_media · photo" }
    chart = {
      type: "image",
      content: "Detailed bar chart showing California housing costs over time with annotations showing yearly percentage changes\nText in image: 45% increase since 2020",
      source_label: "content_media · photo"
    }
    assert_operator service.send(:image_heuristic_score, chart), :>, service.send(:image_heuristic_score, bare)
  end

  # ─── Garbage filter ──────────────────────────────────────────

  test "garbage_atom? filters browser user agent strings" do
    service = ContentAtomMinerService.new(@post)
    atom = { type: "verbatim_quote", content: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36' }
    assert service.send(:garbage_atom?, atom)
  end

  test "garbage_atom? filters very short content" do
    service = ContentAtomMinerService.new(@post)
    atom = { type: "verbatim_quote", content: "eye-popping" }
    assert service.send(:garbage_atom?, atom)
  end

  test "garbage_atom? filters bare numbers" do
    service = ContentAtomMinerService.new(@post)
    atom = { type: "verbatim_quote", content: "$600 million" }
    assert service.send(:garbage_atom?, atom)
  end

  test "garbage_atom? keeps real content" do
    service = ContentAtomMinerService.new(@post)
    atom = { type: "verbatim_quote", content: "Enterprise AI has surged from $1.7B to $37B since 2023" }
    refute service.send(:garbage_atom?, atom)
  end

  test "garbage_atom? always keeps link_card" do
    service = ContentAtomMinerService.new(@post)
    atom = { type: "link_card", content: "https://garryslist.org/posts/test" }
    refute service.send(:garbage_atom?, atom)
  end

  test "garbage_atom? always keeps images even with short content" do
    service = ContentAtomMinerService.new(@post)
    atom = { type: "image", content: "photo", media_id: 1 }
    refute service.send(:garbage_atom?, atom)
  end

  # ─── Dedup ──────────────────────────────────────────────────

  test "dedup_atoms removes duplicate text content" do
    service = ContentAtomMinerService.new(@post)
    atoms = [
      { type: "verbatim_quote", content: "Enterprise AI has surged from $1.7B to $37B" },
      { type: "verbatim_quote", content: "Enterprise AI has surged from $1.7B to $37B" },
      { type: "stat", content: "Different content here for testing purposes" }
    ]
    result = service.send(:dedup_atoms, atoms)
    assert_equal 2, result.length
  end

  test "dedup_atoms removes near-duplicates (case-insensitive, same first 80 chars)" do
    service = ContentAtomMinerService.new(@post)
    atoms = [
      { type: "verbatim_quote", content: "Enterprise AI has surged from $1.7B to $37B since 2023, now capturing 6% of the global SaaS market" },
      { type: "key_point", content: "Enterprise AI has surged from $1.7B to $37B since 2023, now capturing 6% of the global SaaS market and growing faster than any software category in history" }
    ]
    result = service.send(:dedup_atoms, atoms)
    assert_equal 1, result.length, "Atoms sharing the same first 80 chars should dedup"
  end

  test "dedup_atoms deduplicates images by media_id" do
    service = ContentAtomMinerService.new(@post)
    atoms = [
      { type: "image", content: "Chart from source A", media_id: 42 },
      { type: "image", content: "Chart from source B", media_id: 42 },
      { type: "image", content: "Different chart", media_id: 43 }
    ]
    result = service.send(:dedup_atoms, atoms)
    assert_equal 2, result.length
  end

  # ─── Format helpers ──────────────────────────────────────────

  test "format_likes formats thousands" do
    service = ContentAtomMinerService.new(@post)

    assert_equal "4.2K", service.send(:format_likes, 4200)
    assert_equal "1.5M", service.send(:format_likes, 1_500_000)
    assert_equal "500", service.send(:format_likes, 500)
  end
end
