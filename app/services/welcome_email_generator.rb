# Generates a personalized welcome email for a new member.
# Creates a UserEmail with email_type "welcome".
#
# Usage:
#   WelcomeEmailGenerator.new(user).generate!
#
class WelcomeEmailGenerator
  include LlmEmailWriter
  include GarryVoiceConcern

  def initialize(user, corrections: nil)
    @user = user
    @screening = user.applicant_screening
    @membership = user.membership
    @corrections = corrections
  end

  def generate!
    email = find_or_create_email

    # Guard: skip if email is already past generating state (another job completed it)
    # Allow failed emails to be retried.
    unless %w[generating pending failed].include?(email.status)
      Rails.logger.info "[WelcomeEmailGenerator] User #{@user.id} email already #{email.status}, skipping"
      return email
    end

    articles = find_relevant_articles
    prompt = WelcomePromptBuilder.new(
      user: @user,
      screening: @screening,
      articles: articles,
      corrections: @corrections
    ).build

    result = call_email_llm(
      prompt,
      tool_name: "write_welcome_email",
      expected_fields: [:subject, :body],
      channel: :welcome
    )

    if result[:error] || result["error"]
      error_msg = result[:error] || result["error"]
      email.mark_failed!(error_msg)
      return email
    end

    email.mark_generated!(
      generated_subject: result["subject"],
      generated_body: result["body"],
      llm_model: result["llm_model"],
      input_tokens: result["input_tokens"],
      output_tokens: result["output_tokens"],
      llm_duration_ms: result["llm_duration_ms"]
    )
    email
  end

  private

  def find_or_create_email
    @user.welcome_emails.last || UserEmail.create!(
      user: @user,
      email_type: "welcome",
      status: "generating"
    )
  end

  # Find recent posts as structured hashes with channel metadata.
  # Returns a pool of 12 articles: personalized by user interests first,
  # then filled with trending posts. Falls back to 30-day window if needed.
  #
  #   [{title:, url:, tldr:, channels: ["Housing", "State Legislation"]}, ...]
  #
  def find_relevant_articles
    read_post_ids = @user.article_views.pluck(:post_id)

    # Personalized: rank by user interests via RAG
    personalized_posts = personalized_article_pool(read_post_ids)

    # Popularity fallback: fill remaining slots from trending posts
    trending_posts = trending_article_pool(read_post_ids, exclude_ids: personalized_posts.map(&:id))

    # Merge: personalized first (up to 8), then trending to fill to 12
    posts = (personalized_posts.first(8) + trending_posts).first(12)

    # Final fallback: if still empty, expand to 30-day window
    if posts.empty?
      posts = Post.published
        .where(published_at: 30.days.ago..)
        .where.not(id: read_post_ids)
        .includes(:channels)
        .order(view_count_7d: :desc)
        .limit(12)
    end

    posts.map { |post| format_article(post) }
  end

  def personalized_article_pool(read_post_ids)
    results = ContentRelevanceService.for_user(@user, limit: 12,
      source_scope: ContentSource.where(source_type: "blog_post"))

    post_ids = results.filter_map { |r| r[:source].metadata&.dig("post_id")&.to_i }
    post_ids -= read_post_ids

    Post.published
      .where(id: post_ids, published_at: 14.days.ago..)
      .includes(:channels)
      .index_by(&:id)
      .values_at(*post_ids)
      .compact
  rescue => e
    Rails.logger.warn("[WelcomeEmailGenerator] Personalized ranking failed: #{e.message}")
    []
  end

  def trending_article_pool(read_post_ids, exclude_ids: [])
    Post.published
      .where(published_at: 14.days.ago..)
      .where.not(id: read_post_ids + exclude_ids)
      .includes(:channels)
      .order(view_count_7d: :desc)
      .limit(12)
      .to_a
  end

  def format_article(post)
    {
      title: post.title,
      url: article_url(post),
      tldr: post.tldr,
      channels: post.channels.map(&:display_name)
    }
  end

  def article_url(post)
    slug = post.respond_to?(:primary_slug) ? post.primary_slug : (post.slug || post.id)
    "https://garryslist.org/posts/#{slug}"
  end
end
