# Regenerates title, TLDR, representative_post, and per-post commentary for a Story.
#
# Data flow:
#   regenerate!
#     ├─ Load posts + full body text
#     ├─ Build prompt (Opus, Vox-voice commentary instructions)
#     ├─ Call LLM → tool response
#     │    ├─ title, tldr, representative_post_id
#     │    └─ post_commentaries: [{ post_id, commentary }]
#     ├─ Update Story (title, tldr, rep_post, generation_status)
#     └─ Update StoryPost records (commentary per post)
#
class StoryRegenerationService
  include VerboseLogging

  def initialize(story, logger: nil)
    @story = story
    @llm = LlmClient.new(adapter: AnthropicAdapter.new(model: AnthropicAdapter::MODEL_OPUS))
    @log = logger
  end

  # Regenerate title, TLDR, representative_post_id, and per-post commentary.
  # Optionally accepts revision_instructions to guide the LLM.
  def regenerate!(revision_instructions: nil)
    posts = @story.posts.includes(:channels, featured_content_media: [file_attachment: :blob])
    if posts.count < 2
      log "[StoryRegenerationService:#{@story.id}].regenerate! - fewer than 2 posts, skipping"
      return @story
    end

    log "[StoryRegenerationService:#{@story.id}].regenerate! - #{posts.count} posts"

    result = call_llm(posts, revision_instructions)
    return @story unless result

    apply_result(result, posts)
    @story
  end

  private

  def call_llm(posts, revision_instructions)
    prompt = build_prompt(posts, revision_instructions)

    response = @llm.chat(
      messages: [{ role: :user, content: prompt }],
      tools: [regeneration_tool(posts)],
      tool_choice: { type: "tool", name: "regenerate_story" },
      max_tokens: 16384
    )

    tool_use = response[:tool_use]&.first
    unless tool_use
      log "[StoryRegenerationService:#{@story.id}].call_llm - no tool response"
      return nil
    end

    input = tool_use[:input]
    input = input.is_a?(Hash) ? input.with_indifferent_access : input.to_h.with_indifferent_access

    unless input[:title].present? && input[:tldr].present?
      log "[StoryRegenerationService:#{@story.id}].call_llm - missing title or tldr"
      return nil
    end

    log "[StoryRegenerationService:#{@story.id}].call_llm - title: #{input[:title].truncate(60)}"
    input
  end

  def apply_result(result, posts)
    updates = {
      title: result[:title].to_s.strip,
      tldr: result[:tldr].to_s.strip,
      generated_at: Time.current,
      generation_status: "generated"
    }

    # Set representative_post if valid
    rep_id = result[:representative_post_id]&.to_i
    if rep_id && posts.any? { |p| p.id == rep_id }
      updates[:representative_post_id] = rep_id
    end

    @story.update!(updates)

    # Save per-post commentary to StoryPost records
    commentaries = Array(result[:post_commentaries])
    post_ids_set = posts.map(&:id).to_set
    saved_count = 0

    commentaries.each do |entry|
      entry = entry.is_a?(Hash) ? entry.with_indifferent_access : entry.to_h.with_indifferent_access
      pid = entry[:post_id]&.to_i
      text = entry[:commentary].to_s.strip
      next unless pid && post_ids_set.include?(pid) && text.present?

      story_post = @story.story_posts.find_by(post_id: pid)
      if story_post
        story_post.update!(commentary: text)
        saved_count += 1
      end
    end

    log "[StoryRegenerationService:#{@story.id}].apply_result - updated story + #{saved_count} commentaries"
  end

  def build_prompt(posts, revision_instructions)
    # Sort chronologically (oldest first) so the LLM sees the narrative timeline
    sorted_posts = posts.sort_by { |p| p.display_date || p.created_at }

    post_descriptions = sorted_posts.each_with_index.map do |post, idx|
      has_image = post.featured_content_media&.display_image_url.present?
      channels = post.channels.map(&:name).join(", ")
      body_text = (post.body.to_s.presence || post.content&.to_plain_text.to_s).truncate(2000)

      desc = "### Post #{idx + 1} of #{sorted_posts.size} — Post ##{post.id}: \"#{post.title}\"\n"
      desc += "Date: #{(post.display_date || post.created_at)&.strftime('%B %d, %Y')}\n"
      desc += "Channels: #{channels.presence || 'unclassified'}"
      desc += " | #{has_image ? '[HAS IMAGE]' : '[NO IMAGE]'}\n"
      desc += "TLDR: #{post.tldr}\n" if post.tldr.present?
      desc += "Article:\n#{body_text}\n" if body_text.present?
      desc
    end.join("\n---\n")

    prompt = <<~PROMPT
      You are regenerating a Story for Garry's List — a developing narrative that connects related blog posts about Bay Area and California civic issues.

      Current story:
      - Title: "#{@story.title}"
      - TLDR: #{@story.tldr.to_s.truncate(300).presence || "(none)"}

      Posts in this story (CHRONOLOGICAL ORDER — oldest first):

      #{post_descriptions}

      ## Your job

      1. **Title**: A sharp title that captures the DEVELOPING TREND across all posts — NOT the headline of any single article.

         **The test:** Read your title, then read each article title in the story. If your title is essentially the same as one article's headline, you've failed. The story title should make the reader think "oh, there's a PATTERN here."

         **BAD (article headline restated):**
         - "BART's $1.2B Bond Measure Faces Voter Skepticism" (that's one article)
         - "Matt Mahan Announces Governor Run" (that's one event)
         - "BART's Fiscal Meltdown: Overtime Fraud, Fires, and Tax Ransom" (that's smashing article headlines together)

         **GOOD (captures the developing trend):**
         - "BART: Should We Fill It With More Money or Reform It First?"
         - "Matt Mahan Is Building the Anti-Sacramento Campaign"
         - "SF's Courts Keep Letting Killers Walk — And Nobody's Running Against the Judges"

         The title should pose a tension, name a pattern, or frame a question that spans the full set of articles.

      2. **TLDR**: 1-2 sentences summarizing the narrative arc. Name specific harms, specific failures, specific people. No both-sides-ism.

      3. **Representative post**: The post whose image best represents the overall story (prefer posts marked [HAS IMAGE]).

      4. **Per-post commentary**: For each post, write commentary that WEAVES THE NARRATIVE. These sit next to each post on the story page, which displays newest-first. A reader scrolling down is going BACKWARDS in time.

      ## Commentary voice — THE CRITICAL PART

      Each commentary sits next to a post card on the story page. The reader should feel the narrative BUILDING as they scroll through the timeline.

      **The #1 failure mode is clever meta-openers.** NEVER start a commentary with a framing device like "The data confirms the thesis", "Here's where it gets interesting", "The opening salvo", "This is where the bleeding started", "Enter the lawsuit." These are content-free throat-clearing. Just say the thing. Start with the actual fact.

      Each commentary MUST:

      1. **Start with the fact, not a frame**: Lead with what actually happened. "**The Board voted 7-4 to kill a 200-unit project at 16th and Mission** — the same month a UC Berkeley study showed the state needs 3.5 million new units." NOT "This is where the bleeding started. The Board killed a project."

      2. **Thread the narrative with time**: Connect to what came before or after using dates and events, not meta-commentary. "Two weeks after the board rejected the housing proposal, developers filed suit." NOT "Then it got worse."

      3. **Name specifics**: Who did what, when, by how much. "The audit found **$12M in misallocated funds**, including $3.2M in no-bid contracts" not "Financial irregularities were discovered."

      4. **Show arc through facts, not labels**: Don't say "this was the turning point" — describe what happened and the reader will feel it. The progression comes from the CONTENT, not from you narrating the structure.

      **Length**: 200-500 characters each. Punchy. Every word earns its spot. Use **bold** for emphasis on key facts or names.

      **Bad examples** (clever openers, meta-framing):
      - "The data confirms the thesis." ← content-free
      - "Here's where the historical frame drops." ← pretentious throat-clearing
      - "This is where it all began." ← narrator voice, just say what began
      - "Enter the audit." ← cute but empty

      **Good example** (fact-first, threaded, specific):
      "**The Board voted 7-4 to kill a 200-unit project at 16th and Mission**, rejecting 50 below-market-rate units in the process. The vote came weeks after UC Berkeley's Terner Center showed the state needs 3.5 million new units — a gap that would take 47 years to close at current rates."

      Use the regenerate_story tool to return your output.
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

  def regeneration_tool(posts)
    post_ids_with_images = posts.select { |p| p.featured_content_media&.display_image_url.present? }.map(&:id)
    all_post_ids = posts.map(&:id)

    {
      name: "regenerate_story",
      description: "Regenerate a story's title, TLDR, representative post, and per-post commentary.",
      input_schema: {
        type: "object",
        properties: {
          title: {
            type: "string",
            description: "Sharp, specific story title (developing narrative, not broad topic)"
          },
          tldr: {
            type: "string",
            description: "1-2 sentence summary of the narrative arc"
          },
          representative_post_id: {
            type: "integer",
            description: "ID of the post whose image best represents this story. " \
                         "Valid IDs: #{all_post_ids.join(', ')}. " \
                         "Posts with images: #{post_ids_with_images.any? ? post_ids_with_images.join(', ') : 'none'}. " \
                         "Prefer posts with images."
          },
          post_commentaries: {
            type: "array",
            description: "Commentary for each post in the story (200-500 chars each)",
            items: {
              type: "object",
              properties: {
                post_id: {
                  type: "integer",
                  description: "Post ID. Must be one of: #{all_post_ids.join(', ')}"
                },
                commentary: {
                  type: "string",
                  description: "Sharp explainer connecting this post to the story narrative (200-500 chars)"
                }
              },
              required: ["post_id", "commentary"]
            }
          }
        },
        required: ["title", "tldr", "representative_post_id", "post_commentaries"]
      }
    }
  end
end
