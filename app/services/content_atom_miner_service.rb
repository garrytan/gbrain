# Extracts "content atoms" from a Post's Phase 1 research data for thread design.
#
# Content atoms are the most compelling pieces of content from a post:
# stats, banger takes, quote tweets, images, verbatim quotes, news facts,
# screenshottable lines, named persons, experimental ideas, and key points.
# These are the building blocks of viral X threads.
#
# No new API calls needed — everything comes from existing Phase 1 data
# (outline, research_context, bundle media, quotable tweets).
#
# The ranking step uses a Sonnet call to score atoms by "scroll-stopping power."
#
# DEPENDENCY: Reads from post.outline and post.research_context.
# Schema defined in post_research_service.rb complete_research tool (lines 1082-1310).
# X thread assembly evals (test/evals/cases/x_threads/) depend on this output shape.
#
class ContentAtomMinerService
  include VerboseLogging

  MODEL = AnthropicAdapter::MODEL_SONNET

  # @param post [Post] The post to mine atoms from
  def initialize(post)
    @post = post
    @bundle = post.content_bundle
    @outline = post.outline || {}
    @research = post.research_context || {}
  end

  # Mine and rank all content atoms from the post.
  # @return [Array<Hash>] Ranked atoms, each with:
  #   { id:, type:, content:, source:, source_label:, media_id:, media_url:,
  #     quote_tweet_url:, quote_author:, virality_score: }
  def mine!(posting_mode: "auto")
    log "[ContentAtomMinerService].mine! - post=#{@post.id} (#{@post.title.to_s.truncate(50)}) posting_mode=#{posting_mode}"

    atoms = []
    atoms += extract_stats
    atoms += extract_banger_takes
    atoms += extract_quote_tweets unless posting_mode == "auto"
    atoms += extract_images
    atoms += extract_verbatim_quotes
    atoms += extract_news_facts
    atoms += extract_screenshottables
    atoms += extract_named_persons
    atoms += extract_experimental_ideas
    atoms += extract_key_points
    atoms << link_card_atom

    log "[ContentAtomMinerService].mine! - #{atoms.length} raw atoms extracted"

    # Clean: remove garbage, then dedup
    atoms = atoms.reject { |a| garbage_atom?(a) }
    pre_dedup = atoms.length
    atoms = dedup_atoms(atoms)
    log "[ContentAtomMinerService].mine! - #{pre_dedup} after garbage filter, #{atoms.length} after dedup"

    # Assign stable IDs
    atoms.each_with_index { |a, i| a[:id] = "atom_#{i}" }

    indent do
      type_counts = atoms.group_by { |a| a[:type] }.transform_values(&:count)
      type_counts.each { |type, count| log "  #{type}: #{count}" }
    end

    rank_atoms(atoms)
  end

  private

  # ─── Extractors ────────────────────────────────────────────────

  # Combines fact + detail + context into a richer atom content string.
  # Evidence inventory entries often have terse 5-12 word facts — the context
  # and detail fields add the specificity that makes atoms useful.
  def build_atom_content(fact, context: nil, detail: nil)
    parts = [fact&.strip&.chomp(".")]
    parts << detail.strip.chomp(".") if detail.present? && detail != fact
    parts << context.strip.chomp(".") if context.present? && context != fact
    parts.compact.join(". ").concat(".").truncate(2000)
  end

  def extract_stats
    evidence = @research["evidence_inventory"] || []
    evidence
      .select { |e| e["type"] == "statistic" }
      .map do |e|
        {
          type: "stat",
          content: build_atom_content(e["fact"], context: e["context"], detail: e["detail"]),
          source: e["source"],
          source_label: "evidence_inventory"
        }
      end
  end

  def extract_banger_takes
    elements = @outline["sounds_like_garry"] || []
    elements
      .select { |e| (e["score"] || 0) >= 75 }
      .sort_by { |e| -(e["score"] || 0) }
      .map do |e|
        {
          type: "banger_take",
          content: e["element"],
          source: "sounds_like_garry (score #{e["score"]})",
          source_label: "sounds_like_garry · score #{e["score"]}"
        }
      end
  end

  def extract_quote_tweets
    return [] unless @bundle

    tweets = []
    @bundle.content_sources.where(source_type: "tweet").each do |source|
      tweet_id = source.metadata&.dig("tweet_id")
      author = source.metadata&.dig("author_username") || source.metadata&.dig("author")
      next unless tweet_id && author

      text = source.raw_content.presence || source.generated_summary.presence || source.title.presence || "(tweet)"
      likes = source.metadata&.dig("metrics", "like_count")

      tweets << {
        type: "quote_tweet",
        content: text,
        source: source.source_url,
        source_label: likes ? "bundle tweet · #{format_likes(likes)} likes" : "bundle tweet",
        quote_tweet_url: "https://x.com/#{author}/status/#{tweet_id}",
        quote_author: author
      }
    end
    tweets
  end

  def extract_images
    return [] unless @bundle

    images = []
    @bundle.content_sources.includes(:content_media).each do |source|
      source.content_media.each do |cm|
        next if cm.deleted_at.present?
        next unless cm.photo? || cm.video?

        desc = cm.visual_description.presence ||
               cm.media_metadata&.dig("alt_text").presence ||
               cm.media_type

        # Build rich context: description + source info + OCR text
        parts = [desc.to_s]
        parts << "From: #{source.author}" if source.respond_to?(:author) && source.author.present?
        parts << "Source: #{source.title.truncate(100)}" if source.respond_to?(:title) && source.title.present?
        parts << "Text in image: #{cm.extracted_text.truncate(2000)}" if cm.extracted_text.present?
        full_content = parts.join("\n")

        images << {
          type: "image",
          content: full_content,
          source: "content_media ##{cm.id}",
          source_label: "content_media · #{cm.media_type}",
          media_id: cm.id,
          media_url: cm.public_url
        }
      end
    end
    images.first(20)
  end

  def extract_verbatim_quotes
    return [] unless @bundle

    quotes = []
    @bundle.content_sources.where.not(source_type: "tweet").each do |source|
      summary = source.generated_summary.to_s
      # Extract {{verbatim:text}} tags
      summary.scan(/\{\{verbatim:(.+?)\}\}/m).each do |match|
        text = match[0].strip
        quotes << {
          type: "verbatim_quote",
          content: text.truncate(2000),
          source: source.source_url || source.title,
          source_label: "#{source.source_type} · verbatim"
        }
      end
    end
    quotes
  end

  def extract_news_facts
    evidence = @research["evidence_inventory"] || []
    evidence
      .select { |e| %w[event policy mechanism date].include?(e["type"]) }
      .map do |e|
        {
          type: "news_fact",
          content: build_atom_content(e["fact"], context: e["context"], detail: e["detail"]),
          source: e["source"],
          source_label: "evidence_inventory · #{e["type"]}"
        }
      end
  end

  def extract_screenshottables
    lines = @outline["screenshottable_lines"] || []
    lines.map do |line|
      {
        type: "screenshottable",
        content: line,
        source: "outline",
        source_label: "screenshottable_lines"
      }
    end
  end

  def extract_named_persons
    evidence = @research["evidence_inventory"] || []
    evidence
      .select { |e| e["type"] == "named_person" }
      .map do |e|
        {
          type: "named_person",
          content: e["fact"],
          source: e["source"],
          source_label: "evidence_inventory · named_person"
        }
      end
  end

  def extract_experimental_ideas
    ideas = @outline["experimental_ideas"] || []
    ideas.map do |idea|
      {
        type: "experimental_idea",
        content: idea.to_s.truncate(2000),
        source: "outline",
        source_label: "experimental_ideas · wild card"
      }
    end
  end

  def extract_key_points
    sections = @outline["sections"] || []
    points = []
    sections.each do |section|
      (section["key_points"] || []).each do |point|
        points << {
          type: "key_point",
          content: point.to_s.truncate(2000),
          source: section["header"] || "outline section",
          source_label: "outline · #{(section["theme"] || section["header"]).to_s.truncate(30)}"
        }
      end
    end
    points
  end

  def link_card_atom
    {
      type: "link_card",
      content: @post.article_url,
      source: "article URL",
      source_label: "article link (always last tweet)"
    }
  end

  # ─── Cleaning ────────────────────────────────────────────────

  # Garbage atoms: too short, user agents, bare numbers, meaningless fragments.
  GARBAGE_PATTERNS = [
    /\AMozilla\/\d/,           # Browser user agent strings
    /\AAppleWebKit/,
    /\AHTML, like Gecko/,
    /\A[\d.,\s%$]+\z/,        # Just numbers/currency with no words
  ].freeze

  MIN_CONTENT_LENGTH = 15     # Atoms shorter than this are not useful

  def garbage_atom?(atom)
    return false if atom[:type] == "link_card" # always keep
    return false if atom[:type] == "image"     # images are useful even with short content

    content = atom[:content].to_s.strip
    return true if content.length < MIN_CONTENT_LENGTH
    return true if GARBAGE_PATTERNS.any? { |p| content.match?(p) }

    false
  end

  # Dedup atoms by normalized content (first 80 chars, downcased, whitespace-collapsed).
  # For images, dedup by media_id instead (same image from multiple sources).
  def dedup_atoms(atoms)
    seen = Set.new
    atoms.select do |atom|
      key = if atom[:media_id]
        "media_#{atom[:media_id]}"
      else
        atom[:content].to_s.downcase.gsub(/\s+/, " ").strip[0, 80]
      end
      seen.add?(key) # returns nil if already present
    end
  end

  # ─── Ranking ─────────────────────────────────────────────────

  def rank_atoms(atoms)
    # For small atom lists, use heuristic scoring (no API call needed)
    if atoms.length <= 3
      atoms.each { |a| a[:virality_score] = heuristic_score(a) }
      return atoms.sort_by { |a| -(a[:virality_score] || 0) }
    end

    begin
      ranked = llm_rank(atoms)
      ranked.sort_by { |a| -(a[:virality_score] || 0) }
    rescue => e
      log "[ContentAtomMinerService].rank_atoms - LLM ranking failed: #{e.message}, using heuristic"
      atoms.each { |a| a[:virality_score] = heuristic_score(a) }
      atoms.sort_by { |a| -(a[:virality_score] || 0) }
    end
  end

  def llm_rank(atoms)
    # Build a concise description of each atom for the LLM — show more context
    atom_descriptions = atoms.each_with_index.map do |a, i|
      label = a[:source_label].to_s
      "#{i}. [#{a[:type]}] #{a[:content].to_s.truncate(2000)} (#{label})"
    end.join("\n")

    prompt = <<~PROMPT
      You are scoring content atoms as BUILDING BLOCKS for an X/Twitter thread about:

      Title: #{@post.title}
      TLDR: #{@post.tldr.to_s.truncate(300)}

      Score each atom 0-100 for how useful it is as a thread building block.

      HIGH scores (80-100):
      - Specific numbers/stats that advance the article's argument
      - Bold takes that sound like the author (punchy, opinionated, direct)
      - Quotes from named people that support or challenge the thesis
      - Charts/images with data that reinforce a point
      - Controversial claims that invite engagement

      MID scores (50-79):
      - Supporting evidence that's relevant but not punchy
      - Generic industry data tangentially related
      - Quotes that are interesting but don't advance the argument

      LOW scores (0-49):
      - Generic quotes that could be about anything
      - Content unrelated to the article's core argument
      - Boilerplate, promotional copy, or filler
      - Quotes that don't add anything the article doesn't already say better

      USE THE FULL RANGE. A good distribution has scores from 30-95, not 60-85.

      Atoms:
      #{atom_descriptions}

      Return a JSON array of #{atoms.length} scores in the same order, e.g. [92, 45, 78, ...]
      Return ONLY the JSON array, nothing else.
    PROMPT

    adapter = AnthropicAdapter.new(model: MODEL)
    response = adapter.chat(
      system: "You score content atoms for X thread building potential. Use the full 0-100 range. Return only a JSON array of integers.",
      messages: [{ role: "user", content: prompt }]
    )

    text = response[:content].to_s.strip
    # Extract JSON array from response
    json_match = text[/\[[\d,\s]+\]/]
    if json_match
      scores = JSON.parse(json_match)
      atoms.each_with_index do |a, i|
        a[:virality_score] = (scores[i] || heuristic_score(a)).to_i.clamp(0, 100)
      end
    else
      log "[ContentAtomMinerService].llm_rank - could not parse scores, using heuristic"
      atoms.each { |a| a[:virality_score] = heuristic_score(a) }
    end

    atoms
  end

  def heuristic_score(atom)
    case atom[:type]
    when "stat" then 80
    when "banger_take" then 85
    when "quote_tweet" then 75
    when "image" then image_heuristic_score(atom)
    when "screenshottable" then 82
    when "verbatim_quote" then 65
    when "news_fact" then 60
    when "named_person" then 55
    when "experimental_idea" then 78
    when "key_point" then 65
    when "link_card" then 40
    else 50
    end
  end

  # Score images by richness: charts with OCR > rich descriptions > bare photos.
  # Generic headshot = 55, photo with description = 60-65, chart with OCR = 85.
  def image_heuristic_score(atom)
    content = atom[:content].to_s
    score = 55 # Base: generic photo

    # OCR text present → chart/infographic/document (most valuable)
    score += 20 if content.include?("Text in image:")

    # Rich visual description (Claude Vision analysis)
    desc_length = content.split("\n").first.to_s.length
    if desc_length > 100
      score += 10
    elsif desc_length > 50
      score += 5
    end

    # pdf_chart media type
    score += 10 if atom[:source_label].to_s.include?("pdf_chart")

    score.clamp(0, 100)
  end

  def format_likes(count)
    return count.to_s unless count.is_a?(Numeric)
    if count >= 1_000_000
      "#{(count / 1_000_000.0).round(1)}M"
    elsif count >= 1_000
      "#{(count / 1_000.0).round(1)}K"
    else
      count.to_s
    end
  end
end
