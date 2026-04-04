# Admin user lookup with full context. ADMIN ONLY.
#
# ─── Data Assembly ────────────────────────────────────────────
#
#   find_users(query)
#   │ includes: :membership, :applicant_screening, :social_connections
#   │
#   ├── Single result? → format_user_detail(user)
#   │   │
#   │   ├── format_profile_section ──────── name, email, created, blocked, admin
#   │   ├── format_screening_section ────── affinity_score, flags, recommendation
#   │   ├── format_block_list_section ───── BlockListMatcher.check_user (rescue)
#   │   ├── format_social_section ───────── X handle, LinkedIn URL, verified
#   │   ├── format_email_section ────────── EmailEvent.stats_for + bounce (rescue)
#   │   ├── format_essays_section ───────── why_join, civic_anger_story, etc.
#   │   ├── format_activity_section ─────── devices, chat conversations (rescue)
#   │   └── admin link ──────────────────── /admin/users/{id}
#   │
#   └── Multiple results? → format_user_list (compact table)
#
module ChatTools
  class LookupUserTool < BaseTool
    MAX_RESULTS = 5

    def self.name
      "lookup_user"
    end

    def self.description
      "Look up a user by name, email, or ID. ADMIN ONLY. " \
        "Returns full profile: screening detail, flags, block list matches, " \
        "social connections, email engagement, application essays, and admin links."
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
      return "This tool is only available to admin users." unless user.admin? && user.blocked_at.nil?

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
      scope = User.real.includes(:membership, :applicant_screening, :social_connections)

      if query.match?(/\A\d+\z/)
        found = scope.find_by(id: query.to_i)
        found ? [found] : []
      elsif query.include?("@")
        found = scope.find_by(email_address: query.downcase)
        found ? [found] : []
      else
        sanitized = query.gsub(/[%_]/, "")
        return [] if sanitized.blank?
        scope.where("name ILIKE ?", "%#{sanitized}%").limit(MAX_RESULTS).to_a
      end
    end

    def format_user_detail(u)
      output = String.new
      output << format_profile_section(u)
      output << format_screening_section(u)
      output << format_block_list_section(u)
      output << format_social_section(u)
      output << format_email_section(u)
      output << format_essays_section(u)
      output << format_activity_section(u)
      output << "\n[Admin profile](/admin/users/#{u.id})"
      output
    end

    def format_profile_section(u)
      output = String.new
      output << "## #{u.name || 'Unknown'}\n\n"
      output << "- **ID:** #{u.id}\n"
      output << "- **Email:** #{u.email_address}\n"
      output << "- **Membership:** #{membership_status(u)}\n"
      output << "- **Admin:** #{u.admin? ? 'Yes' : 'No'}\n"
      output << "- **Created:** #{u.created_at&.strftime('%Y-%m-%d')}\n"
      output << "- **City:** #{u.city}\n" if u.city.present?
      output << "- **District:** #{u.supervisor_district}\n" if u.supervisor_district.present?
      if u.blocked_at.present?
        output << "- **⚠ BLOCKED** since #{u.blocked_at.strftime('%Y-%m-%d')}\n"
      end
      output
    end

    def format_screening_section(u)
      screening = u.applicant_screening
      return "" unless screening

      output = String.new
      output << "\n## Screening\n\n"
      output << "- **Affinity score:** #{screening.affinity_score}\n"
      output << "- **Recommendation:** #{screening.recommendation}\n"
      output << "- **Status:** #{screening.screening_status}\n"
      output << "- **Summary:** #{screening.admin_summary}\n" if screening.admin_summary.present?

      if screening.flags.present? && screening.flags.any?
        output << "- **Flags:**\n"
        screening.flags.each do |flag|
          output << "  - #{flag['severity']}: #{flag['category']} — #{flag['detail']}\n"
        end
      end

      output
    end

    def format_block_list_section(u)
      matches = BlockListMatcher.check_user(u)
      return "" if matches.empty?

      output = String.new
      output << "\n## Block List Matches\n\n"
      matches.each do |m|
        output << "- **#{m.confidence}** match (#{m.match_type}): @#{m.blocked_account.username}\n"
      end
      output
    rescue => e
      Rails.logger.warn("[ADMIN_LOOKUP] block list check failed for user=#{u.id}: #{e.message}")
      "\n## Block List Matches\n\n_Block list check unavailable._\n"
    end

    def format_social_section(u)
      connections = u.social_connections.select(&:active?)
      return "" if connections.empty?

      output = String.new
      output << "\n## Social Connections\n\n"
      connections.each do |sc|
        verified = sc.verified_at.present? ? "verified" : "unverified"
        case sc.provider
        when "x"
          output << "- **X:** @#{sc.username} (#{verified})\n"
        when "linkedin"
          output << "- **LinkedIn:** #{sc.profile_url || sc.username} (#{verified})\n"
        else
          output << "- **#{sc.provider.capitalize}:** #{sc.username} (#{verified})\n"
        end
      end
      output
    end

    def format_email_section(u)
      stats = EmailEvent.stats_for(u.email_address)
      return "" if stats.values.sum == 0

      bounced = EmailEvent.currently_bounced_emails([u.email_address]).include?(u.email_address)

      output = String.new
      output << "\n## Email Engagement\n\n"
      output << "- **Sent:** #{stats[:sent]}, **Delivered:** #{stats[:delivered]}\n"
      output << "- **Opened:** #{stats[:opened]}, **Clicked:** #{stats[:clicked]}\n"
      if stats[:bounced] > 0 || stats[:complained] > 0
        output << "- **Bounced:** #{stats[:bounced]}, **Complained:** #{stats[:complained]}\n"
      end
      if bounced
        output << "- **⚠ CURRENTLY BOUNCED** — email delivery is blocked\n"
      end
      output
    rescue => e
      Rails.logger.warn("[ADMIN_LOOKUP] email stats failed for user=#{u.id}: #{e.message}")
      ""
    end

    def format_essays_section(u)
      m = u.membership
      return "" unless m

      essays = {
        "Why join" => m.try(:why_join),
        "Civic issues" => m.try(:civic_issues),
        "Most broken" => m.try(:most_broken),
        "Influential leader" => m.try(:influential_leader),
        "Grew up" => m.try(:grew_up),
        "Civic anger story" => m.try(:civic_anger_story)
      }.select { |_, v| v.present? }

      return "" if essays.empty?

      output = String.new
      output << "\n## Application Essays\n\n"
      essays.each do |label, text|
        output << "**#{label}:** #{text}\n\n"
      end
      output
    end

    def format_activity_section(u)
      device_count = u.device_sightings.select(:device_fingerprint_id).distinct.count
      conversation_count = u.chat_conversations.count
      message_count = conversation_count > 0 ? u.chat_conversations.joins(:chat_messages).count : 0

      return "" if device_count == 0 && conversation_count == 0

      output = String.new
      output << "\n## Activity\n\n"
      if device_count > 0
        output << "- **Devices:** #{device_count}"
        output << " ⚠ (multiple devices)" if device_count > 3
        output << "\n"
      end
      if conversation_count > 0
        output << "- **Chat:** #{conversation_count} conversations, #{message_count} messages\n"
      end
      output
    rescue => e
      Rails.logger.warn("[ADMIN_LOOKUP] activity stats failed for user=#{u.id}: #{e.message}")
      ""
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
