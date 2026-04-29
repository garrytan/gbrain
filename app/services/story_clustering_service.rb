class StoryClusteringService
  include VerboseLogging

  def initialize(logger: nil)
    @llm = LlmClient.new(adapter: AnthropicAdapter.new(model: AnthropicAdapter::MODEL_SONNET))
    @log = logger
  end

  # Main entry point: cluster all published posts into stories
  # Returns { created: N, updated: N, archived: N, consolidated: N, on_deck: N }
  #
  # Pipeline:
  #   compute!
  #     ├─ consolidate_duplicates! ──── Phase A (pre-clustering)
  #     │    ├─ For each pair with >50% overlap:
  #     │    │    ├─ Both admin_edited_at? (active) → SKIP
  #     │    │    ├─ Bigger absorbs smaller (ties: lower ID wins)
  #     │    │    └─ Calls Story#merge_from!
  #     │    └─ Single-pass (next daily run catches cascades)
  #     │
  #     ├─ RELOAD existing_stories (stale after consolidation)
  #     ├─ cluster_with_llm → { stories:, on_deck: }
  #     │
  #     ├─ apply_results ──────────── Phase B (post-clustering)
  #     │    ├─ story_id present? → update existing (unchanged)
  #     │    ├─ <3 posts? → auto-redirect to on_deck
  #     │    └─ story_id null?
  #     │         ├─ find_overlapping_story >50%? → merge into it
  #     │         └─ no overlap → Story.create!
  #     │
  #     └─ apply_on_deck_results ── Phase C (on-deck tracking)
  #          └─ Creates/updates stories with status: "on_deck"
  #
  # newsroom: required. Stories are per-newsroom (each Story has newsroom_id NOT NULL).
  # Without scoping, the LLM sees posts from all newsrooms and can cluster GL posts
  # with RA posts; the resulting Story is then bound to whichever newsroom the
  # `pick` query returns first, while its post members may belong to others.
  # Optional revision_instructions: editor guidance appended to the LLM prompt
  def compute!(newsroom:, revision_instructions: nil)
    raise ArgumentError, "newsroom: required" if newsroom.nil?

    posts = Post.published.where(newsroom_id: newsroom.id).includes(:channels).order(display_date: :desc)

    if posts.count < 2
      log "[StoryClusteringService].compute!(#{newsroom.slug}) - fewer than 2 posts, skipping"
      return { created: 0, updated: 0, archived: 0, consolidated: 0, on_deck: 0 }
    end

    # Phase A: consolidate existing duplicates before LLM sees them
    consolidated = consolidate_duplicates!(newsroom)

    # Reload after consolidation (some stories may have been archived)
    existing_stories = Story.active.where(newsroom_id: newsroom.id).includes(:posts, :channels)

    log "[StoryClusteringService].compute!(#{newsroom.slug}) - #{posts.count} posts, #{existing_stories.count} existing stories (#{consolidated} consolidated)"

    # Build context for LLM
    post_context = format_posts(posts)
    story_context = format_existing_stories(existing_stories)

    # Single LLM call to cluster
    result = cluster_with_llm(post_context, story_context, revision_instructions)
    return { created: 0, updated: 0, archived: 0, consolidated: consolidated, on_deck: 0 } unless result

    stories_data = result[:stories]
    on_deck_data = result[:on_deck]

    # Apply clustering results (Phase B: post-clustering guard included)
    counts = apply_results(stories_data, on_deck_data, existing_stories, posts, newsroom)
    counts.merge(consolidated: consolidated)
  end

  private

  def cluster_with_llm(post_context, story_context, revision_instructions = nil)
    response = @llm.chat(
      messages: [{ role: :user, content: build_prompt(post_context, story_context, revision_instructions) }],
      tools: [clustering_tool],
      tool_choice: { type: "tool", name: "cluster_stories" },
      max_tokens: 16384
    )

    tool_use = response[:tool_use]&.first
    unless tool_use
      log "[StoryClusteringService].cluster_with_llm - no tool response", level: :warn
      return nil
    end

    input = tool_use[:input]
    stories = input.is_a?(Hash) ? input["stories"] || input[:stories] : nil

    unless stories.is_a?(Array)
      log "[StoryClusteringService].cluster_with_llm - invalid response format", level: :warn
      return nil
    end

    on_deck = input.is_a?(Hash) ? input["on_deck"] || input[:on_deck] || [] : []
    on_deck = [] unless on_deck.is_a?(Array)

    # Log narrative threads for auditability
    stories.each do |s|
      thread = s.is_a?(Hash) ? (s["narrative_thread"] || s[:narrative_thread]) : nil
      log "[StoryClusteringService].narrative_thread - \"#{s['title'] || s[:title]}\": #{thread}" if thread.present?
    end

    log "[StoryClusteringService].cluster_with_llm - LLM returned #{stories.length} stories, #{on_deck.length} on-deck"
    { stories: stories, on_deck: on_deck }
  end

  # ─────────────────────────────────────────────────────────
  # apply_results decision tree:
  #
  #   <3 posts? ──── YES ──→ Auto-redirect to on_deck
  #        │
  #   story_id present? ─── YES ──→ Update existing
  #        │                          ├─ admin_edited_at? → preserve title/tldr, union posts
  #        │                          └─ else → full update
  #        NO
  #        │
  #   find_overlapping_story >50%?
  #        │
  #       YES ──→ Merge into existing (same as update branch)
  #        │
  #        NO ──→ Create new story
  #
  #   For stories NOT in LLM output:
  #
  #   admin_edited_at? ─── NO, on_deck? ─── NO ──→ Archive
  #        │                    │
  #       YES ──→ Preserve     YES ──→ Preserve
  # ─────────────────────────────────────────────────────────
  def apply_results(story_data_list, on_deck_data_list, existing_stories, all_posts, newsroom)
    post_lookup = all_posts.index_by(&:id)
    touched_story_ids = []
    created = 0
    updated = 0
    redirected_to_on_deck = []

    story_data_list.each do |data|
      data = data.is_a?(Hash) ? data.with_indifferent_access : data.to_h.with_indifferent_access
      story_id = data[:story_id]
      title = data[:title].to_s.strip
      tldr = data[:tldr].to_s.strip
      post_ids = Array(data[:post_ids]).map(&:to_i).select { |id| post_lookup.key?(id) }

      next if title.blank? || post_ids.empty?

      # Auto-redirect sub-threshold stories to on_deck (Decision 1B)
      if post_ids.length < 3
        log "[StoryClusteringService].apply - auto-redirecting \"#{title}\" to on_deck (#{post_ids.length} posts < 3 minimum)"
        redirected_to_on_deck << data
        next
      end

      if post_ids.length > 8
        log "[StoryClusteringService].apply - WARNING: oversized story \"#{title}\" has #{post_ids.length} posts (>8 max)", level: :warn
      end

      if story_id.present?
        story = existing_stories.find { |s| s.id == story_id.to_i }
        next unless story

        if story.admin_edited_at?
          merged_post_ids = (story.post_ids | post_ids) - (story.excluded_post_ids || [])
          story.update!(status: "published", generated_at: Time.current)
          story.post_ids = merged_post_ids
          log "[StoryClusteringService].apply - preserved admin-edited Story##{story.id}: #{story.title} (#{merged_post_ids.length} posts)"
        else
          story.update!(title: title, tldr: tldr, status: "published", generated_at: Time.current)
          story.post_ids = post_ids
        end
        finalize_story!(story, touched_story_ids)
        updated += 1
        log "[StoryClusteringService].apply - updated Story##{story.id}: #{story.title} (#{story.post_ids.length} posts)" unless story.admin_edited_at?
      else
        overlapping = find_overlapping_story(post_ids, existing_stories, touched_story_ids)

        if overlapping
          if overlapping.admin_edited_at?
            merged_post_ids = (overlapping.post_ids | post_ids) - (overlapping.excluded_post_ids || [])
            overlapping.update!(status: "published", generated_at: Time.current)
            overlapping.post_ids = merged_post_ids
          else
            merged_post_ids = (overlapping.post_ids | post_ids)
            overlapping.update!(title: title, tldr: tldr, status: "published", generated_at: Time.current)
            overlapping.post_ids = merged_post_ids
          end
          finalize_story!(overlapping, touched_story_ids)
          updated += 1
          log "[StoryClusteringService].apply - merged into Story##{overlapping.id}: #{overlapping.title} (#{overlapping.post_ids.length} posts, overlap guard)"
        else
          # Defense-in-depth: scope new Story to the compute! caller's newsroom.
          # post_ids were filtered through post_lookup which only contains posts
          # from this newsroom, but pinning newsroom_id explicitly keeps the
          # invariant clear.
          story = Story.create!(
            title: title,
            tldr: tldr,
            status: "published",
            generated_at: Time.current,
            newsroom_id: newsroom.id
          )
          story.post_ids = post_ids
          finalize_story!(story, touched_story_ids)
          created += 1
          log "[StoryClusteringService].apply - created Story##{story.id}: #{title} (#{post_ids.length} posts)"
        end
      end
    end

    # Phase C: apply on_deck results (including auto-redirected sub-threshold stories)
    all_on_deck = (on_deck_data_list || []) + redirected_to_on_deck
    on_deck_count = apply_on_deck_results(all_on_deck, existing_stories, post_lookup, touched_story_ids, newsroom)

    # Archive stories that weren't in the LLM output
    # Preserve: admin-edited stories and on_deck stories (Decision 2B)
    archived = 0
    existing_stories.reject { |s| touched_story_ids.include?(s.id) }.each do |story|
      if story.admin_edited_at?
        log "[StoryClusteringService].apply - preserved admin-edited Story##{story.id}: #{story.title} (not in LLM output)"
      elsif story.on_deck?
        log "[StoryClusteringService].apply - preserved on_deck Story##{story.id}: #{story.title} (not in LLM output)"
      else
        story.update!(status: "archived")
        archived += 1
        log "[StoryClusteringService].apply - archived Story##{story.id}: #{story.title}"
      end
    end

    { created: created, updated: updated, archived: archived, on_deck: on_deck_count, touched_story_ids: touched_story_ids }
  end

  # Phase C: create/update on_deck stories from LLM on_deck array + auto-redirected
  def apply_on_deck_results(on_deck_data_list, existing_stories, post_lookup, touched_story_ids, newsroom)
    count = 0

    on_deck_data_list.each do |data|
      data = data.is_a?(Hash) ? data.with_indifferent_access : data.to_h.with_indifferent_access
      story_id = data[:story_id]
      title = data[:title].to_s.strip
      tldr = data[:tldr].to_s.strip
      post_ids = Array(data[:post_ids]).map(&:to_i).select { |id| post_lookup.key?(id) }

      next if title.blank? || post_ids.empty?

      if story_id.present?
        story = existing_stories.find { |s| s.id == story_id.to_i }
        next unless story

        story.update!(title: title, tldr: tldr, status: "on_deck", generated_at: Time.current) unless story.admin_edited_at?
        story.post_ids = post_ids
        finalize_story!(story, touched_story_ids)
      else
        story = Story.create!(
          title: title,
          tldr: tldr,
          status: "on_deck",
          generated_at: Time.current,
          newsroom_id: newsroom.id
        )
        story.post_ids = post_ids
        finalize_story!(story, touched_story_ids)
      end
      count += 1
      log "[StoryClusteringService].apply - on_deck Story##{story.id}: #{title} (#{post_ids.length} posts)"
    end

    count
  end

  # Common tail: recompute channels/stats and track as touched
  def finalize_story!(story, touched_story_ids)
    story.recompute_channels!
    story.recompute_stats!
    touched_story_ids << story.id
  end

  # Phase A: pre-clustering consolidation.
  # Single-pass: merges stories with >50% post overlap.
  # Bigger story absorbs smaller. Ties: lower ID wins.
  # Admin-edited stories (<14d) are never absorbed; both admin-edited = skip.
  def consolidate_duplicates!(newsroom)
    stories = Story.active.where(newsroom_id: newsroom.id).includes(:posts).order(id: :asc).to_a
    merged_count = 0
    archived_ids = Set.new

    # Build inverted index: post_id → stories containing that post
    post_to_stories = Hash.new { |h, k| h[k] = [] }
    stories.each do |story|
      story.post_ids.each { |pid| post_to_stories[pid] << story }
    end

    # Collect candidate pairs (stories sharing at least one post)
    # Only these pairs can possibly have >50% overlap — skip the rest
    candidate_pairs = Set.new
    post_to_stories.each_value do |group|
      next if group.size < 2
      group.combination(2).each do |a, b|
        pair = a.id < b.id ? [a, b] : [b, a]
        candidate_pairs << pair
      end
    end

    candidate_pairs.each do |a, b|
      next if archived_ids.include?(a.id) || archived_ids.include?(b.id)

      a_ids = a.post_ids.to_set
      b_ids = b.post_ids.to_set
      next if a_ids.empty? || b_ids.empty?

      overlap = (a_ids & b_ids).size
      min_size = [a_ids.size, b_ids.size].min
      next unless overlap.to_f / min_size > 0.5

      # Determine winner (bigger) and loser (smaller)
      winner, loser = if a.post_count > b.post_count
        [a, b]
      elsif b.post_count > a.post_count
        [b, a]
      else
        a.id < b.id ? [a, b] : [b, a]  # tie: older wins
      end

      # Admin-edited stories (<14d) are never absorbed
      if loser.admin_edited_at?
        if winner.admin_edited_at?
          log "[StoryClusteringService].consolidate - SKIP both admin-edited: Story##{a.id} vs Story##{b.id}"
          next
        else
          # Swap: admin-edited story becomes winner
          winner, loser = loser, winner
        end
      end

      log "[StoryClusteringService].consolidate - merging Story##{loser.id} (#{loser.post_count}p) into Story##{winner.id} (#{winner.post_count}p)"
      winner.merge_from!(loser)
      archived_ids << loser.id
      merged_count += 1
    end

    log "[StoryClusteringService].consolidate - #{merged_count} merges" if merged_count > 0
    merged_count
  end

  # Find an existing active story with >50% post overlap with proposed_post_ids.
  # Returns the story, or nil if no overlap found.
  def find_overlapping_story(proposed_post_ids, existing_stories, already_touched_ids)
    return nil if proposed_post_ids.empty?

    proposed_set = proposed_post_ids.to_set

    existing_stories.each do |story|
      existing_set = story.post_ids.to_set
      next if existing_set.empty?

      overlap = (proposed_set & existing_set).size
      min_size = [proposed_set.size, existing_set.size].min
      next unless overlap.to_f / min_size > 0.5

      return story
    end

    nil
  end

  def format_posts(posts)
    posts.map do |post|
      channels = post.channels.map(&:display_name).join(", ")
      date = (post.display_date || post.published_at)&.strftime("%b %d, %Y")
      tldr = post.tldr.to_s.truncate(200)
      "- Post ##{post.id}: \"#{post.title}\" (#{date}) [#{channels}]\n  TLDR: #{tldr}"
    end.join("\n")
  end

  def format_existing_stories(stories)
    return "None yet." if stories.empty?

    published = stories.reject(&:on_deck?)
    on_deck = stories.select(&:on_deck?)

    lines = published.map { |story| format_single_story(story) }

    if on_deck.any?
      lines << "\n### On-Deck Stories (1-2 posts, may be ready to promote with new posts)"
      lines += on_deck.map { |story| format_single_story(story) }
    end

    lines.join("\n")
  end

  def format_single_story(story)
    post_ids = story.post_ids.sort.join(", ")
    admin_marker = story.admin_edited_at? ? " [ADMIN EDITED - preserve title and TLDR]" : ""
    lines = ["- Story ##{story.id}: \"#{story.title}\" (posts: #{post_ids})#{admin_marker}"]
    lines << "  TLDR: #{story.tldr}" if story.tldr.present?
    lines << "  Editor notes: #{story.revision_instructions}" if story.revision_instructions.present?
    if story.admin_edited_at? && story.excluded_post_ids.present?
      lines << "  Excluded posts: #{story.excluded_post_ids.join(', ')}"
    end
    lines.join("\n")
  end

  def build_prompt(post_context, story_context, revision_instructions = nil)
    prompt = <<~PROMPT
      You are organizing blog posts into developing Stories for Garry's List, a civic engagement platform.

      ## All Published Posts

      #{post_context}

      ## Existing Stories (including on-deck stories that may be ready to promote)

      #{story_context}

      ## Instructions

      Group these posts into Stories. A Story is a **specific developing narrative** — not a broad topic (channels already handle that).

      ## Sizing Rules (CRITICAL)

      1. **Minimum 3 posts** to be a published story. Stories with 1-2 posts go in the `on_deck` array.
      2. **Ideal range: 4-6 posts.** This is the sweet spot for narrative depth.
      3. **Maximum 8 posts.** If you have 9+ posts on a topic, SPLIT into sub-narratives. Example: 12 Mahan posts → "Mahan's Housing Record" (4 posts) + "Mahan's Governor Campaign" (5 posts) + "Mahan vs Special Interests" (3 posts). Each must have its own specific thread.
      4. **3-post stories are OK only if the posts are tightly connected** — same specific event, person, or policy. NOT loosely related by broad theme.

      ## Narrative Coherence (CRITICAL — the #1 failure mode)

      A story MUST have a specific, testable narrative thread. Apply this acid test: "Could I explain in ONE SENTENCE what connects ALL posts in this story, without using a broad topic label?"

      **GOOD narratives (specific, testable):**
      - "BART is asking for more funding while avoiding structural reform" — every post is specifically about BART's funding or reform debate
      - "Matt Mahan is building a gubernatorial campaign on his San Jose record" — every post is about Mahan's political trajectory
      - "SF Drug Court is diverting violent felons into programs where most fail" — every post is about the same diversion program

      **BAD narratives (vague, topic-level):**
      - "Fighting the system" — too vague
      - "California budget problems" — this would lump BART overtime fraud with SFUSD pension costs with state spending. Those are THREE different stories with different actors, different mechanisms, different solutions.
      - "Progressive politics" — catch-all that mixes unrelated issues
      - "Tech and innovation" — lumps AI agent market analysis with metaprompting tutorials with Anthropic platform complaints

      **The acid test for each post:** Take any post in the story. Can you explain in ONE SENTENCE how it connects to the story's specific narrative thread? If your explanation uses broad words like "related to," "also about," "similarly," or "in the same space as" — the post does NOT belong.

      **Real example of what NOT to do:** Two BART articles (about BART fires, BART closures) + one SFUSD pension article. The pension article is about SFUSD's costs, not BART. The fact that both involve "public sector pensions" is a TOPIC connection, not a NARRATIVE connection. The SFUSD article belongs in an SFUSD story.

      **Real example of what NOT to do:** Mixing AI agent market analysis + metaprompting tutorials + Red Robin business failure + "boil the ocean" essays + Anthropic platform complaints into one "AI boom" story. These are 4-5 separate narratives with different actors and different threads.

      ## Post Overlap Rules

      - A post CAN appear in at most 2 stories, and ONLY if it genuinely advances both specific narratives.
      - A post in 3+ stories means your clustering is too loose. Assign it to the story where it fits best.
      - Shared posts should be the exception, not the rule.

      ## Story Titles — The Trend, Not the Article

      Titles MUST represent the developing TREND or narrative arc. They must NOT restate any individual article's headline.

      **The test:** Read your proposed title, then read each article title. If your title matches or closely paraphrases one article's headline, you've failed.

      **BAD (headline of one article restated):**
      - "BART's Fiscal Meltdown: Overtime Fraud, Encampment Fires, and the Tax Ransom" (this is just combining article headlines)
      - "SF's AI Boom Defies Every Other Tech Hub" (this is one article)
      - "Oakland Lost Three Pro Teams" (this is one article)

      **GOOD (the developing narrative arc):**
      - "BART: Should We Fill It With More Money or Reform It First?"
      - "The AI Talent War Is Reshaping San Francisco's Economy"
      - "Oakland's Institutional Collapse: No Teams, No Solutions, No Accountability"

      The title should pose a tension, name a pattern, or frame a question that spans the full set of articles.

      ## Existing Story Management

      - Keep existing stories stable (use their story_id) when they still make sense.
      - Stories marked [ADMIN EDITED] MUST keep their exact title and TLDR unchanged. You MAY suggest new post_ids. You MUST include them in your output.
      - Respect per-story "Editor notes."
      - **On-deck promotion:** Check existing on_deck stories. If new posts bring one to 3+ posts with a coherent narrative, promote it to the main stories array.
      - Standalone essays that don't cluster with anything should NOT be forced into a story.

      ## TLDR Rules

      Sharp, direct voice. Name specific harms, specific failures, specific people. No both-sides-ism. 2-3 sentences max.

      ## Output Format

      Use the cluster_stories tool. Return TWO arrays:
      - `stories`: Clusters with 3+ posts (will be published)
      - `on_deck`: Clusters with 1-2 posts (tracked but not shown to users)

      For each story, include a `narrative_thread`: one sentence explaining the specific thread that connects all posts. This is for auditability — it should pass the acid test above.
    PROMPT

    if revision_instructions.present?
      prompt += <<~REVISION

        ═══ FINAL INSTRUCTIONS FROM EDITOR ═══
        These override any conflicting instructions above:
        #{revision_instructions}
      REVISION
    end

    prompt
  end

  def clustering_tool
    story_item_schema = {
      type: "object",
      properties: {
        story_id: {
          type: ["integer", "null"],
          description: "Existing story ID to update, or null for a new story"
        },
        title: {
          type: "string",
          description: "Sharp title capturing the developing TREND, not any single article's headline"
        },
        tldr: {
          type: "string",
          description: "2-3 sentence summary in a direct, pointed voice"
        },
        post_ids: {
          type: "array",
          items: { type: "integer" },
          description: "IDs of posts belonging to this story (3-8 for published, 1-2 for on_deck)"
        },
        narrative_thread: {
          type: "string",
          description: "One sentence explaining the specific thread connecting all posts (must pass acid test)"
        }
      },
      required: ["title", "tldr", "post_ids", "narrative_thread"]
    }

    {
      name: "cluster_stories",
      description: "Group posts into story clusters (3+ posts) and on-deck candidates (1-2 posts)",
      input_schema: {
        type: "object",
        properties: {
          stories: {
            type: "array",
            items: story_item_schema,
            description: "Published stories with 3+ posts each"
          },
          on_deck: {
            type: "array",
            items: story_item_schema,
            description: "Emerging stories with 1-2 posts, tracked but not published"
          }
        },
        required: ["stories", "on_deck"]
      }
    }
  end

  def log(msg, level: :info)
    if @log
      @log.call(msg)
    else
      Rails.logger.send(level, msg)
    end
  end
end
