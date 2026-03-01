module ChatTools
  class LookupUserTool < BaseTool
    MAX_RESULTS = 5

    def self.name
      "lookup_user"
    end

    def self.description
      "Look up a user by name, email, or ID. ADMIN ONLY. " \
        "Returns profile summary, membership status, screening score, and admin link."
    end

    def self.input_schema
      {
        type: "object",
        properties: {
          query: {
            type: "string",
            description: "User name, email address, or numeric ID"
          }
        },
        required: ["query"]
      }
    end

    def call(input)
      return "This tool is only available to admin users." unless user.admin?

      query = (input["query"] || input[:query]).to_s.strip
      return "Please provide a name, email, or user ID to search." if query.blank?

      users = find_users(query)

      if users.empty?
        "No users found matching '#{query}'."
      elsif users.length == 1
        format_user_detail(users.first)
      else
        format_user_list(users, query)
      end
    rescue => e
      Rails.logger.error("[ADMIN_LOOKUP] user=#{user.id} error=#{e.class}: #{e.message}")
      Sentry.capture_exception(e, level: :warning, extra: { tool: "lookup_user", user_id: user.id }) if defined?(Sentry)
      "Error looking up user: #{e.message}"
    end

    private

    def find_users(query)
      scope = User.real.includes(:membership, :applicant_screening)

      if query.match?(/\A\d+\z/)
        # Numeric → find by ID
        found = scope.find_by(id: query.to_i)
        found ? [found] : []
      elsif query.include?("@")
        # Email → exact match
        found = scope.find_by(email_address: query.downcase)
        found ? [found] : []
      else
        # Name → ILIKE search (sanitize wildcards)
        sanitized = query.gsub(/[%_]/, "")
        return [] if sanitized.blank?
        scope.where("name ILIKE ?", "%#{sanitized}%").limit(MAX_RESULTS).to_a
      end
    end

    def format_user_detail(u)
      output = String.new
      output << "## #{u.name || 'Unknown'}\n\n"
      output << "- **ID:** #{u.id}\n"
      output << "- **Email:** #{u.email_address}\n"
      output << "- **Membership:** #{membership_status(u)}\n"
      output << "- **Admin:** #{u.admin? ? 'Yes' : 'No'}\n"
      output << "- **Created:** #{u.created_at&.strftime('%Y-%m-%d')}\n"

      if u.applicant_screening
        output << "- **Screening score:** #{u.applicant_screening.affinity_score}\n"
        output << "- **Screening status:** #{u.applicant_screening.screening_status}\n"
      end

      output << "- **City:** #{u.city}\n" if u.city.present?
      output << "- **District:** #{u.supervisor_district}\n" if u.supervisor_district.present?
      output << "\n[Admin link](/admin/users/#{u.id})"
      output
    end

    def format_user_list(users, query)
      output = String.new
      output << "Found #{users.length} users matching '#{query}':\n\n"
      output << "| ID | Name | Email | Membership |\n"
      output << "| --- | --- | --- | --- |\n"
      users.each do |u|
        output << "| #{u.id} | #{u.name} | #{u.email_address} | #{membership_status(u)} |\n"
      end
      output
    end

    def membership_status(u)
      if u.membership.nil?
        "No application"
      else
        u.membership.status&.capitalize || "Unknown"
      end
    end
  end
end
