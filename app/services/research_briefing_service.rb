# Phase 1b: Research Briefing
#
# Produces a structured, thematic research dossier from Phase 1a output.
# Designed for two consumers:
#   1. Sanjana (human writer) — admin UI renders it as a browsable research notebook
#   2. Phase 2 LLM writer (future) — could replace flat format_research_context
#
# Pipeline position:
#
#   Phase 1a (Opus)  →  RAG materialization  →  Phase 1b (Sonnet)  →  Outline-only check  →  Phase 2
#   research!()          materialize_rag()       generate!()            skip or continue        write
#
# Architecture:
#   - Single Sonnet call with forced tool_choice (same pattern as SourceAuditService)
#   - Non-fatal: rescued at pipeline level, returns nil on failure
#   - Input: Phase 1a research hash + bundle source content + media catalog
#   - Output: JSONB hash with topic_summary, sections[], key_figures[], open_questions[], narrative_threads[]
#
# Cost: ~$0.05-0.10/post (Sonnet, single call, ~4-8K input tokens, ~2-4K output)
#
class ResearchBriefingService
  def initialize(bundle, research:, outline:, associated_bundles: [])
    @bundle = bundle
    @research = research
    @outline = outline
    @associated_bundles = associated_bundles
    @llm = LlmClient.new(adapter: AnthropicAdapter.new(model: AnthropicAdapter::MODEL_SONNET))
  end

  # Returns a Hash matching the research_briefing JSONB schema, or nil on failure.
  def generate!
    prompt = build_prompt
    response = @llm.chat(
      messages: [{ role: :user, content: prompt }],
      tools: [briefing_tool],
      tool_choice: { type: "tool", name: "compile_research_briefing" },
      max_tokens: 16384
    )

    extract_briefing(response)
  end

  private

  # ─────────────────────────────────────────────────────────────
  # PROMPT CONSTRUCTION
  # ─────────────────────────────────────────────────────────────

  def build_prompt
    sections = []

    sections << <<~HEADER
      You are a senior research analyst preparing a comprehensive briefing dossier for a journalist.

      Your job is to organize ALL available research into a structured, thematic briefing that a writer
      can scan quickly. This is NOT an outline or an article — it is organized raw material with every
      claim attributed to its source.

      Rules:
      1. Include source_url ONLY when you have the exact article URL from context. An honest null source_url with a good source_label is better than an imprecise URL. If you cannot attribute a claim at all, do not include it.
      2. Group items by TOPIC/THEME, not by source. A single article may contribute items to multiple sections.
      3. Use the exact media IDs from the media catalog — do not invent IDs.
      4. Distinguish item types precisely: "statistic" for quantifiable facts, "quote" for direct quotes
         with speaker attribution, "story" for narrative anecdotes, "event" for dated occurrences,
         "policy" for government/org actions with mechanisms.
      5. For quotes, always include the speaker field with the person's full name.
      6. Sections should be ordered by editorial importance (most newsworthy first).
      7. Open questions should identify genuine gaps in the research — things a writer would want
         to investigate further, not rhetorical questions.
      8. Narrative threads should identify potential story angles with honest strength assessments.
    HEADER

    # Phase 1a research findings
    sections << format_research_findings

    # Source content (fresh from bundle)
    sections << format_source_content

    # Media catalog
    sections << format_media_catalog

    # Outline summary (so briefing aligns with outline structure)
    sections << format_outline_summary

    sections.compact.join("\n\n")
  end

  def format_research_findings
    return nil unless @research.present?

    parts = ["## PHASE 1 RESEARCH FINDINGS\n"]

    # Evidence inventory (the richest structured data from Phase 1a)
    if @research[:evidence_inventory].present?
      parts << "### Evidence Inventory"
      @research[:evidence_inventory].each do |item|
        item = item.is_a?(Hash) ? item.with_indifferent_access : {}
        parts << "- [#{item[:type]}] #{item[:fact]} (source: #{item[:source]})"
      end
    end

    # Key facts
    if @research[:key_facts].present?
      parts << "\n### Key Facts"
      @research[:key_facts].each { |f| parts << "- #{f}" }
    end

    # Prior takes (Garry's positions)
    if @research[:prior_takes].present?
      parts << "\n### Prior Takes / Existing Positions"
      @research[:prior_takes].each do |take|
        take = take.is_a?(Hash) ? take.with_indifferent_access : {}
        parts << "- Topic: #{take[:topic]}"
        parts << "  Position: #{take[:position]}"
        parts << "  Source: #{take[:source]}" if take[:source].present?
        parts << "  Quote: \"#{take[:quote]}\"" if take[:quote].present?
      end
    end

    # Related context
    if @research[:related_context].present?
      parts << "\n### Related Context"
      @research[:related_context].each do |ctx|
        ctx = ctx.is_a?(Hash) ? ctx.with_indifferent_access : {}
        parts << "- #{ctx[:topic]}: #{ctx[:summary]}"
        parts << "  Source: #{ctx[:source]}" if ctx[:source].present?
      end
    end

    # Source density + weakest point (quality signals)
    if @research[:source_density].present?
      parts << "\n### Research Quality"
      parts << "- Source density: #{@research[:source_density]}"
      parts << "- Weakest point: #{@research[:weakest_point]}" if @research[:weakest_point].present?
    end

    parts.join("\n")
  end

  def format_source_content
    all_items = collect_all_bundle_items
    return nil if all_items.values.all?(&:empty?)

    parts = ["## SOURCE CONTENT\n"]

    # Tweets
    tweets = all_items[:root] + all_items[:quoted] + all_items[:thread]
    if tweets.any?
      parts << "### Tweets"
      tweets.each do |item|
        source = item.content_source
        next unless source
        username = source.metadata&.dig("author_username") || "unknown"
        parts << "- @#{username}: #{source.raw_content&.truncate(500)}"
        parts << "  URL: #{source.source_url}" if source.source_url.present?
      end
    end

    # Linked articles
    if all_items[:linked].any?
      parts << "\n### Linked Articles"
      all_items[:linked].each do |item|
        source = item.content_source
        next unless source

        domain = begin
          URI.parse(source.source_url).host&.sub(/^www\./, "")
        rescue StandardError
          nil
        end

        parts << "- #{source.title || 'Untitled'} (#{domain})"
        parts << "  URL: #{source.source_url}"

        # Include summary or truncated content
        content = source.generated_summary.presence || source.clean_content.presence || source.raw_content.to_s
        if content.present?
          parts << "  Content: #{content.truncate(2000)}"
        end
      end
    end

    parts.join("\n")
  end

  def format_media_catalog
    all_media = collect_all_bundle_media
    return nil if all_media.empty?

    parts = ["## MEDIA CATALOG\n"]
    parts << "Reference these by their numeric ID when including media in briefing sections.\n"

    all_media.each do |media|
      source = media.content_source
      type_label = media.video? ? "VIDEO" : "PHOTO"

      desc_parts = ["- ID:#{media.id} [#{type_label}]"]

      if source&.source_type == "tweet"
        username = source.metadata&.dig("author_username") || "unknown"
        desc_parts << "from @#{username}'s tweet"
      elsif source
        desc_parts << "from #{source.title || source.source_url}"
      end

      if media.photo? && media.visual_description.present?
        desc_parts << "— #{media.displayable_visual_description}"
      end

      if media.photo? && media.extracted_text.present?
        desc_parts << "(OCR: #{media.extracted_text.truncate(100)})"
      end

      if media.video? && media.extracted_text.present?
        desc_parts << "(transcript: #{media.extracted_text.truncate(100)})"
      end

      parts << desc_parts.join(" ")
    end

    parts.join("\n")
  end

  def format_outline_summary
    return nil unless @outline.present?

    parts = ["## OUTLINE CONTEXT\n"]
    parts << "The Phase 1 research produced this outline. Align your briefing sections with these themes.\n"

    if @outline[:article_type].present?
      parts << "Article type: #{@outline[:article_type]}"
    end

    if @outline[:hook].present?
      parts << "Hook: #{@outline[:hook]}"
    end

    if @outline[:sections].present?
      parts << "\nSections:"
      @outline[:sections].each_with_index do |section, i|
        section = section.is_a?(Hash) ? section.with_indifferent_access : {}
        parts << "  #{i + 1}. #{section[:header]} — #{section[:theme]}"
      end
    end

    parts.join("\n")
  end

  # ─────────────────────────────────────────────────────────────
  # DATA COLLECTION (re-formatted fresh from bundle)
  # ─────────────────────────────────────────────────────────────

  def collect_all_bundle_items
    items = { root: [], quoted: [], thread: [], linked: [] }

    all_bundles.each do |bundle|
      items[:root] += bundle.content_bundle_items.where(role: :root).includes(:content_source).to_a
      items[:quoted] += bundle.content_bundle_items.where(role: :quoted).includes(:content_source).to_a
      items[:thread] += bundle.content_bundle_items.where(role: [:thread_item, :thread_context]).includes(:content_source).to_a
      items[:linked] += bundle.content_bundle_items.where(role: :linked_article).includes(:content_source).to_a
    end

    items
  end

  def collect_all_bundle_media
    media = []

    all_bundles.each do |bundle|
      bundle.content_sources.each do |source|
        source.content_media.photos.where("COALESCE(metadata->>'source', '') != ?", "video_thumbnail").each { |m| media << m }
        source.content_media.videos.each { |m| media << m }

        source.linked_articles.each do |article|
          article.content_media.photos.where("COALESCE(metadata->>'source', '') != ?", "video_thumbnail").each { |m| media << m }
          article.content_media.videos.each { |m| media << m }
        end
      end
    end

    media.uniq { |m| m.original_url || m.id }
  end

  def all_bundles
    return @all_bundles_cache if @all_bundles_cache

    bundle_ids = [@bundle, *@associated_bundles].compact.map(&:id)
    @all_bundles_cache = ContentBundle.where(id: bundle_ids)
                                      .includes(content_sources: [:content_media, { linked_articles: :content_media }])
                                      .to_a
  end

  # ─────────────────────────────────────────────────────────────
  # TOOL SCHEMA
  # ─────────────────────────────────────────────────────────────

  def briefing_tool
    {
      name: "compile_research_briefing",
      description: "Compile all research into a structured, thematic briefing dossier organized by topic. " \
                   "Every claim must be attributed to a specific source with a URL.",
      input_schema: {
        type: "object",
        properties: {
          topic_summary: {
            type: "string",
            description: "1-paragraph overview of the research landscape: what this story is about, " \
                         "the key tensions, and what makes it timely."
          },
          sections: {
            type: "array",
            minItems: 1,
            maxItems: 12,
            description: "Thematic sections grouping related evidence. Order by editorial importance.",
            items: {
              type: "object",
              properties: {
                title: {
                  type: "string",
                  description: "Section theme name (e.g. 'Crime & Public Safety', 'Fiscal Structure', 'Education Reform')"
                },
                summary: {
                  type: "string",
                  description: "2-3 sentence synthesis of findings in this area."
                },
                items: {
                  type: "array",
                  minItems: 1,
                  description: "Individual evidence items. Each must have a source_url.",
                  items: {
                    type: "object",
                    properties: {
                      type: {
                        type: "string",
                        enum: %w[statistic quote story event policy],
                        description: "statistic: quantifiable fact. quote: direct quote with speaker. " \
                                     "story: narrative anecdote. event: dated occurrence. policy: government/org action."
                      },
                      content: {
                        type: "string",
                        description: "The factual claim, quote text, or story summary."
                      },
                      source_url: {
                        type: "string",
                        description: "Exact URL of the source. Include ONLY when you have the precise article URL from context. Omit if you only know the domain."
                      },
                      source_label: {
                        type: "string",
                        description: "Human-readable source name (e.g. 'SF Chronicle', 'GrowSF', '@garaborgarry')."
                      },
                      speaker: {
                        type: "string",
                        description: "For quotes: full name of the person quoted."
                      },
                      context: {
                        type: "string",
                        description: "Optional additional context: why this matters, trend direction, caveats."
                      }
                    },
                    required: %w[type content source_label]
                  }
                },
                media: {
                  type: "array",
                  description: "Media assets relevant to this section. Use IDs from the media catalog.",
                  items: {
                    type: "object",
                    properties: {
                      media_id: { type: "integer", description: "ContentMedia ID from the media catalog." },
                      description: { type: "string", description: "Why this media is relevant to this section." }
                    },
                    required: %w[media_id description]
                  }
                },
                sources: {
                  type: "array",
                  description: "Deduplicated list of all sources referenced in this section's items.",
                  items: {
                    type: "object",
                    properties: {
                      url: { type: "string" },
                      title: { type: "string" },
                      domain: { type: "string" }
                    },
                    required: %w[url domain]
                  }
                }
              },
              required: %w[title summary items]
            }
          },
          key_figures: {
            type: "array",
            description: "Notable people mentioned across the research. Consolidate facts per person.",
            items: {
              type: "object",
              properties: {
                name: { type: "string", description: "Full name." },
                role: { type: "string", description: "Role or title (e.g. 'Mayor of San Francisco')." },
                key_facts: {
                  type: "array",
                  items: { type: "string" },
                  description: "Important facts about this person relevant to the story."
                },
                key_quotes: {
                  type: "array",
                  items: { type: "string" },
                  description: "Direct quotes from this person."
                },
                source_urls: {
                  type: "array",
                  items: { type: "string" },
                  description: "URLs where information about this person was found."
                }
              },
              required: %w[name role key_facts source_urls]
            }
          },
          open_questions: {
            type: "array",
            description: "Genuine gaps in the research a writer should investigate further.",
            items: {
              type: "object",
              properties: {
                question: { type: "string", description: "The question that remains unanswered." },
                context: {
                  type: "string",
                  description: "Why this question matters and what partial evidence exists."
                }
              },
              required: %w[question context]
            }
          },
          narrative_threads: {
            type: "array",
            description: "Potential story angles identified in the research.",
            items: {
              type: "object",
              properties: {
                angle: { type: "string", description: "The story angle in one sentence." },
                supporting_evidence: {
                  type: "array",
                  items: { type: "string" },
                  description: "Key evidence supporting this angle."
                },
                potential_strength: {
                  type: "string",
                  enum: %w[strong moderate speculative],
                  description: "How well-supported this angle is by the available evidence."
                }
              },
              required: %w[angle supporting_evidence potential_strength]
            }
          }
        },
        required: %w[topic_summary sections]
      }
    }
  end

  # ─────────────────────────────────────────────────────────────
  # RESPONSE EXTRACTION
  # ─────────────────────────────────────────────────────────────

  def extract_briefing(response)
    tool_use = response.dig(:tool_use)&.first
    return nil unless tool_use

    input = tool_use[:input]
    input = input.is_a?(Hash) ? input.with_indifferent_access : {}

    # Return the briefing hash (will be stored as JSONB)
    {
      "topic_summary" => input[:topic_summary].to_s,
      "sections" => normalize_sections(input[:sections] || []),
      "key_figures" => normalize_key_figures(input[:key_figures] || []),
      "open_questions" => normalize_open_questions(input[:open_questions] || []),
      "narrative_threads" => normalize_narrative_threads(input[:narrative_threads] || [])
    }
  end

  def normalize_sections(sections)
    sections.map do |section|
      section = section.is_a?(Hash) ? section.with_indifferent_access : {}
      {
        "title" => section[:title].to_s,
        "summary" => section[:summary].to_s,
        "items" => (section[:items] || []).map { |item|
          item = item.is_a?(Hash) ? item.with_indifferent_access : {}
          {
            "type" => item[:type].to_s,
            "content" => item[:content].to_s,
            "source_url" => item[:source_url].to_s,
            "source_label" => item[:source_label].to_s,
            "speaker" => item[:speaker].to_s.presence,
            "context" => item[:context].to_s.presence
          }.compact
        },
        "media" => (section[:media] || []).map { |m|
          m = m.is_a?(Hash) ? m.with_indifferent_access : {}
          { "media_id" => m[:media_id].to_i, "description" => m[:description].to_s }
        },
        "sources" => (section[:sources] || []).map { |s|
          s = s.is_a?(Hash) ? s.with_indifferent_access : {}
          { "url" => s[:url].to_s, "title" => s[:title].to_s.presence, "domain" => s[:domain].to_s }.compact
        }
      }
    end
  end

  def normalize_key_figures(figures)
    figures.map do |fig|
      fig = fig.is_a?(Hash) ? fig.with_indifferent_access : {}
      {
        "name" => fig[:name].to_s,
        "role" => fig[:role].to_s,
        "key_facts" => (fig[:key_facts] || []).map(&:to_s),
        "key_quotes" => (fig[:key_quotes] || []).map(&:to_s),
        "source_urls" => (fig[:source_urls] || []).map(&:to_s)
      }
    end
  end

  def normalize_open_questions(questions)
    questions.map do |q|
      q = q.is_a?(Hash) ? q.with_indifferent_access : {}
      { "question" => q[:question].to_s, "context" => q[:context].to_s }
    end
  end

  def normalize_narrative_threads(threads)
    threads.map do |t|
      t = t.is_a?(Hash) ? t.with_indifferent_access : {}
      {
        "angle" => t[:angle].to_s,
        "supporting_evidence" => (t[:supporting_evidence] || []).map(&:to_s),
        "potential_strength" => t[:potential_strength].to_s
      }
    end
  end
end
