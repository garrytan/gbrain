# Creates a draft Post from a prompt (with optional URLs and article idea),
# then kicks off the appropriate generation job.
#
# The prompt is a free-form text that can contain both instructions and URLs.
# URLs are extracted automatically (whitespace-delimited https?:// pattern)
# using Post#extract_urls_from_instructions.
#
# Flow (with URLs):
#   PostCreationService.create!
#   ┌─────────────────────────────────┐
#   │ 1. Create placeholder source    │
#   │ 2. Create ContentBundle         │  ← wrapped in transaction
#   │ 3. Create draft Post            │
#   │ 4. Link article_idea (if any)   │
#   └──────────────┬──────────────────┘
#                  │
#                  ▼
#   PostReingestJob.perform_later(post.id, thinking_mode:, skip_discovery:)  ← if URLs present
#   PostRegenerationJob.perform_later(post.id, thinking_mode:, skip_discovery:)  ← if no URLs
#
# Usage:
#   post = PostCreationService.new(prompt: "Write about housing https://x.com/...", author: user).create!
#   post = PostCreationService.new(prompt: "An idea without URLs", author: user, article_idea: idea, tier: "lfg").create!
#
class PostCreationService
  def initialize(prompt:, author:, newsroom: nil, article_idea: nil, tier: "quick", outline_only: false, writing_voice: nil, writing_context: nil, skip_discovery: false)
    @prompt = prompt.to_s.strip
    @author = author
    @newsroom = newsroom
    @article_idea = article_idea
    @tier = tier.to_s
    @outline_only = outline_only
    @writing_voice = writing_voice
    @writing_context = writing_context
    @skip_discovery = skip_discovery
  end

  def create!
    raise ArgumentError, "Prompt is required" if @prompt.blank?

    post = nil

    ActiveRecord::Base.transaction do
      # 1. Create a placeholder ContentSource as bundle root, scoped to the
      #    target newsroom (per-newsroom independent ingestion).
      root_source = ContentSource.create!(
        newsroom: @newsroom,
        source_type: :article,
        source_url: "admin://generated-#{SecureRandom.uuid}",
        title: "Admin-generated bundle",
        crawl_status: :crawl_complete
      )

      # 2. Create a ContentBundle in the same newsroom. As of 2026-04-27,
      #    bundles are per-newsroom (newsroom_id NOT NULL); the
      #    "global raw material" model was retired in favor of brand
      #    isolation across newsrooms.
      bundle = ContentBundle.create!(
        newsroom: @newsroom,
        root_content_source: root_source,
        bundle_type: :single,
        completeness_status: :completeness_pending,
        post_worthy: true,
        feed_eligible: true
      )
      bundle.content_bundle_items.create!(
        content_source: root_source,
        role: :root,
        position: 0
      )

      # 3. Create draft Post
      post = Post.create!(
        content_bundle: bundle,
        author: @author,
        newsroom: @newsroom,
        title: "Generating...",
        status: "draft",
        generation_status: "generating",
        generation_tier: @tier,
        visibility: "public",
        user_prompt: @prompt,
        display_date: Time.current,
        async_job_type: "generating",
        async_job_started_at: Time.current,
        article_idea: @article_idea,
        outline_only: @outline_only,
        writing_voice: @writing_voice,
        writing_context: @writing_context
      )
      post.post_authors.create!(user_id: @author.id, position: 0)

      # 4. Link article idea back to post
      @article_idea&.update!(post: post, status: "generating")
    end

    # Enqueue job outside transaction so it only runs if commit succeeds
    begin
      urls = post.extract_urls_from_instructions
      thinking_mode = "max_thinking"  # Always Opus+adaptive, ThinkingStrategy auto-detects depth
      if urls.any?
        PostReingestJob.perform_later(post.id, thinking_mode: thinking_mode, skip_discovery: @skip_discovery)
      else
        PostRegenerationJob.perform_later(post.id, thinking_mode: thinking_mode, skip_discovery: @skip_discovery)
      end
    rescue ActiveJob::EnqueueError, Errno::ECONNREFUSED => e
      Rails.logger.error("[PostCreationService] Job enqueue failed for Post##{post.id}: #{e.class}: #{e.message}")
      post.update!(generation_status: "failed", async_job_type: nil, async_job_started_at: nil)
      Sentry.capture_exception(e, extra: { post_id: post.id }) if defined?(Sentry)
    end

    post
  end
end
