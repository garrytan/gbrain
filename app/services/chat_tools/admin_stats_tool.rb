module ChatTools
  class AdminStatsTool < BaseTool
    VALID_CATEGORIES = %w[members content engagement applications emails].freeze

    def self.name
      "admin_stats"
    end

    def self.description
      "Get pre-built admin metrics for the platform. ADMIN ONLY. " \
        "Categories: #{VALID_CATEGORIES.join(', ')}. Accepts an optional period in days (default 30)."
    end

    def self.input_schema
      {
        type: "object",
        properties: {
          category: {
            type: "string",
            description: "One of: #{VALID_CATEGORIES.join(', ')}",
            enum: VALID_CATEGORIES
          },
          period_days: {
            type: "integer",
            description: "Number of days to look back (default: 30)"
          }
        },
        required: ["category"]
      }
    end

    def call(input)
      return "This tool is only available to admin users." unless user.admin? && user.blocked_at.nil?

      category = (input["category"] || input[:category]).to_s.strip.downcase
      period_days = (input["period_days"] || input[:period_days] || 30).to_i.clamp(1, 365)
      cutoff = period_days.days.ago

      unless VALID_CATEGORIES.include?(category)
        return "Error: Invalid category '#{category}'. Valid categories: #{VALID_CATEGORIES.join(', ')}"
      end

      send("stats_#{category}", cutoff, period_days)
    rescue => e
      Rails.logger.error("[ADMIN_STATS] user=#{user.id} error=#{e.class}: #{e.message}")
      Sentry.capture_exception(e, level: :warning, extra: { tool: "admin_stats", user_id: user.id }) if defined?(Sentry)
      "Error fetching stats: #{e.message}"
    end

    private

    def stats_members(cutoff, period_days)
      total_users = User.real.count
      new_users = User.real.where("created_at >= ?", cutoff).count
      total_members = Membership.where(status: "active").count
      new_members = Membership.where(status: "active").where("updated_at >= ?", cutoff).count

      <<~STATS
        ## Member Stats (last #{period_days} days)

        | Metric | Value |
        | --- | --- |
        | Total users (real) | #{total_users} |
        | New signups (#{period_days}d) | #{new_users} |
        | Active members | #{total_members} |
        | Newly activated (#{period_days}d) | #{new_members} |
      STATS
    end

    def stats_content(cutoff, period_days)
      total_posts = Post.count
      new_posts = Post.where("created_at >= ?", cutoff).count
      published_posts = Post.where.not(published_at: nil).count

      <<~STATS
        ## Content Stats (last #{period_days} days)

        | Metric | Value |
        | --- | --- |
        | Total posts | #{total_posts} |
        | New posts (#{period_days}d) | #{new_posts} |
        | Published posts | #{published_posts} |
      STATS
    end

    def stats_engagement(cutoff, period_days)
      chat_conversations = ChatConversation.where("created_at >= ?", cutoff).count
      chat_messages = ChatMessage.where("created_at >= ?", cutoff).count
      article_views = ArticleView.where("created_at >= ?", cutoff).count if defined?(ArticleView)

      output = <<~STATS
        ## Engagement Stats (last #{period_days} days)

        | Metric | Value |
        | --- | --- |
        | New chat conversations | #{chat_conversations} |
        | Chat messages | #{chat_messages} |
      STATS
      output << "| Article views | #{article_views} |\n" if article_views
      output
    end

    def stats_applications(cutoff, period_days)
      total_screenings = ApplicantScreening.count
      recent_screenings = ApplicantScreening.where("created_at >= ?", cutoff).count
      pending = Membership.where(status: "pending").count
      approved = Membership.where(status: "approved").count
      rejected = Membership.where(status: "rejected").count

      <<~STATS
        ## Application Stats (last #{period_days} days)

        | Metric | Value |
        | --- | --- |
        | Total screenings | #{total_screenings} |
        | Recent screenings (#{period_days}d) | #{recent_screenings} |
        | Pending applications | #{pending} |
        | Approved | #{approved} |
        | Rejected | #{rejected} |
      STATS
    end

    def stats_emails(cutoff, period_days)
      digest_runs = DigestRun.where("created_at >= ?", cutoff).count
      sent_digests = DigestRun.where(status: "sent").where("created_at >= ?", cutoff).count

      <<~STATS
        ## Email Stats (last #{period_days} days)

        | Metric | Value |
        | --- | --- |
        | Digest runs (#{period_days}d) | #{digest_runs} |
        | Sent digests (#{period_days}d) | #{sent_digests} |
      STATS
    end
  end
end
