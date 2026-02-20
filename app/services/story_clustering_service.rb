class StoryClusteringService
  include VerboseLogging

  def initialize(logger: nil)
    @llm = LlmClient.new(adapter: AnthropicAdapter.new(model: AnthropicAdapter::MODEL_SONNET))
    @log = logger
  end

  # Main entry point: cluster all published posts into stories
  # Returns { created: N, updated: N, archived: N }
  # Optional revision_instructions: editor guidance appended to the LLM prompt
  def compute!(revision_instructions: nil)
    posts = Post.published.includes(:channels).order(display_date: :desc)
    existing_stories = Story.active.includes(:posts, :channels)

    log "[StoryClusteringService].compute! - #{posts.count} posts, #{existing_stories.count} existing stories"

    if posts.count < 2
      log "[StoryClusteringService].compute! - fewer than 2 posts, skipping"
      return { created: 0, updated: 0, archived: 0 }
    end

    # Build context for LLM
    post_context = format_posts(posts)
    story_context = format_existing_stories(existing_stories)

    # Single LLM call to cluster
    result = cluster_with_llm(post_context, story_context, revision_instructions)
    return { created: 0, updated: 0, archived: 0 } unless result

    # Apply clustering results
    apply_results(result, existing_stories, posts)
  end

  private

  def cluster_with_llm(post_context, story_context, revision_instructions = nil)
    response = @llm.chat(
      messages: [{ role: :user, content: build_prompt(post_context, story_context, revision_instructions) }],
      tools: [clustering_tool],
      tool_choice: { type: "tool", name: "cluster_stories" },
      max_tokens: 8192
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

    log "[StoryClusteringService].cluster_with_llm - LLM returned #{stories.length} stories"
    stories
  end

  # ─────────────────────────────────────────────────────────
  # apply_results decision tree:
  #
  #   story_id present? ─── NO ──→ Create new story
  #        │
  #       YES
  #        │
  #   admin_edited_at? ─── NO ──→ Full update (title/tldr/posts)
  #        │
  #       YES
  #        │
  #   ├─ Skip title/tldr overwrite
  #   └─ Post IDs = (current ∪ llm_suggested) - excluded_post_ids
  #
  #   For stories NOT in LLM output:
  #
  #   admin_edited_at? ─── NO ──→ Archive
  #        │
  #       YES ──→ Preserve (skip archive)
  # ─────────────────────────────────────────────────────────
  def apply_results(story_data_list, existing_stories, all_posts)
    post_lookup = all_posts.index_by(&:id)
    touched_story_ids = []
    created = 0
    updated = 0

    story_data_list.each do |data|
      data = data.is_a?(Hash) ? data.with_indifferent_access : data.to_h.with_indifferent_access
      story_id = data[:story_id]
      title = data[:title].to_s.strip
      tldr = data[:tldr].to_s.strip
      post_ids = Array(data[:post_ids]).map(&:to_i).select { |id| post_lookup.key?(id) }

      next if title.blank? || post_ids.length < 2

      if story_id.present?
        # Update existing story
        story = existing_stories.find { |s| s.id == story_id.to_i }
        next unless story

        if story.admin_edited_at?
          # Admin-edited: preserve title/tldr, merge post_ids
          merged_post_ids = (story.post_ids | post_ids) - (story.excluded_post_ids || [])
          story.update!(status: "published", generated_at: Time.current)
          story.post_ids = merged_post_ids
          log "[StoryClusteringService].apply - preserved admin-edited Story##{story.id}: #{story.title} (#{merged_post_ids.length} posts)"
        else
          # Not admin-edited: full update
          story.update!(title: title, tldr: tldr, status: "published", generated_at: Time.current)
          story.post_ids = post_ids
        end
        story.recompute_channels!
        story.recompute_stats!
        touched_story_ids << story.id
        updated += 1
        log "[StoryClusteringService].apply - updated Story##{story.id}: #{story.title} (#{story.post_ids.length} posts)" unless story.admin_edited_at?
      else
        # Create new story
        story = Story.create!(
          title: title,
          tldr: tldr,
          status: "published",
          generated_at: Time.current
        )
        story.post_ids = post_ids
        story.recompute_channels!
        story.recompute_stats!
        touched_story_ids << story.id
        created += 1
        log "[StoryClusteringService].apply - created Story##{story.id}: #{title} (#{post_ids.length} posts)"
      end
    end

    # Archive stories that weren't in the LLM output
    archived = 0
    existing_stories.reject { |s| touched_story_ids.include?(s.id) }.each do |story|
      if story.admin_edited_at?
        log "[StoryClusteringService].apply - preserved admin-edited Story##{story.id}: #{story.title} (not in LLM output)"
      else
        story.update!(status: "archived")
        archived += 1
        log "[StoryClusteringService].apply - archived Story##{story.id}: #{story.title}"
      end
    end

    { created: created, updated: updated, archived: archived, touched_story_ids: touched_story_ids }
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

    stories.map { |story| format_single_story(story) }.join("\n")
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

      ## Existing Stories

      #{story_context}

      ## Instructions

      Group these posts into Stories. A Story is a **specific developing narrative** — not a broad topic (channels already handle that).

      Rules:
      1. A Story needs at least 2 posts. Don't create single-post stories.
      2. Keep existing stories stable (use their story_id) when they still make sense. Update titles/TLDRs if the narrative has evolved.
      3. Posts can belong to multiple Stories if genuinely relevant to both narratives.
      4. Standalone essays that don't cluster with anything should NOT be forced into a story.
      5. Stories should be SPECIFIC: "Matt Mahan's Governor Campaign" not "California Politics". "The Vicha Ratanapakdee Verdict" not "Crime".
      6. Write TLDRs in a sharp, direct voice. Name specific harms, specific failures, specific people. No both-sides-ism. 2-3 sentences max.
      7. Stories marked [ADMIN EDITED] MUST keep their exact title and TLDR unchanged. You MAY suggest new post_ids for them. You MUST include them in your output.
      8. Respect per-story "Editor notes" when deciding post assignments and title framing.
      9. Per-story editor notes apply to that story only. Global editor instructions (below) override when they conflict.

      Examples of good Story titles:
      - "California's Wealth Tax Will Destroy the Golden Goose"
      - "SFUSD Is Failing 30,000 Kids"
      - "Matt Mahan: The Governor California Needs"
      - "SF's Courts Let Killers Walk Free"

      Examples of BAD Story titles (too broad):
      - "Education Issues"
      - "California Politics"
      - "Public Safety Concerns"

      Use the cluster_stories tool to return your groupings.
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
    {
      name: "cluster_stories",
      description: "Group posts into story clusters",
      input_schema: {
        type: "object",
        properties: {
          stories: {
            type: "array",
            items: {
              type: "object",
              properties: {
                story_id: {
                  type: ["integer", "null"],
                  description: "Existing story ID to update, or null for a new story"
                },
                title: {
                  type: "string",
                  description: "Sharp, specific story title"
                },
                tldr: {
                  type: "string",
                  description: "2-3 sentence summary in a direct, pointed voice"
                },
                post_ids: {
                  type: "array",
                  items: { type: "integer" },
                  description: "IDs of posts belonging to this story"
                }
              },
              required: ["title", "tldr", "post_ids"]
            }
          }
        },
        required: ["stories"]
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
