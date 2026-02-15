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

  # Find articles relevant to the user's interests via RAG.
  # Uses ContentChunk.search with queries built from the user's essays.
  def find_relevant_articles
    queries = build_search_queries
    return [] if queries.empty?

    post_ids = Set.new
    posts = []

    queries.each do |query|
      break if posts.size >= 2

      results = ContentChunk.search(query, limit: 5, weight_by_affinity: false)
      results.each do |chunk|
        post = chunk.content_source&.post
        next unless post&.published?
        next if post_ids.include?(post.id)
        post_ids.add(post.id)
        posts << post
        break if posts.size >= 2
      end
    rescue => e
      Rails.logger.warn "[WelcomeEmailGenerator] RAG search failed for '#{query}': #{e.message}"
    end

    posts
  end

  def build_search_queries
    queries = []
    queries << @membership.civic_issues if @membership&.civic_issues.present?
    queries << @membership.most_broken if @membership&.most_broken.present?
    queries << @membership.influential_leader if @membership&.influential_leader.present?
    queries.first(3)
  end
end
