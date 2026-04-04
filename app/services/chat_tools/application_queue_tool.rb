module ChatTools
  class ApplicationQueueTool < BaseTool
    def self.name
      "application_queue"
    end

    def self.description
      "Get application review queue status. ADMIN ONLY. " \
        "Returns counts by membership status, recent applicants with scores, and a link to the review page."
    end

    def self.input_schema
      {
        type: "object",
        properties: {},
        required: []
      }
    end

    def call(input)
      return "This tool is only available to admin users." unless user.admin? && user.blocked_at.nil?

      output = String.new
      output << "## Application Queue\n\n"
      output << format_counts
      output << format_recent_applicants
      output << "\n[Open review queue](/admin/memberships/review)"
      output
    rescue => e
      Rails.logger.error("[ADMIN_QUEUE] user=#{user.id} error=#{e.class}: #{e.message}")
      Sentry.capture_exception(e, level: :warning, extra: { tool: "application_queue", user_id: user.id }) if defined?(Sentry)
      "Error fetching queue status: #{e.message}"
    end

    private

    def format_counts
      applied = Membership.where(status: "applied").count
      approved = Membership.where(status: "approved").count
      rejected = Membership.where(status: "rejected").count
      active = Membership.where(status: "active").count
      skipped = Membership.where(status: %w[applied approved]).where.not(skipped_at: nil).count

      output = String.new
      output << "| Status | Count |\n"
      output << "| --- | --- |\n"
      output << "| Applied (pending review) | #{applied} |\n"
      output << "| Approved (welcome email stage) | #{approved} |\n"
      output << "| Skipped | #{skipped} |\n"
      output << "| Rejected | #{rejected} |\n"
      output << "| Active members | #{active} |\n"
      output << "\n"
      output
    end

    def format_recent_applicants
      recent = Membership.where(status: %w[applied approved])
        .includes(user: :applicant_screening)
        .order(created_at: :desc)
        .limit(5)

      return "_No pending applications._\n" if recent.empty?

      output = String.new
      output << "### Recent Applicants\n\n"
      output << "| Name | Email | Score | Recommendation | Applied |\n"
      output << "| --- | --- | --- | --- | --- |\n"
      recent.each do |m|
        u = m.user
        s = u.applicant_screening
        output << "| #{u.name || 'Unknown'} | #{u.email_address} | #{s&.affinity_score || '—'} | #{s&.recommendation || '—'} | #{m.created_at.strftime('%Y-%m-%d')} |\n"
      end
      output << "\n"
      output
    end
  end
end
