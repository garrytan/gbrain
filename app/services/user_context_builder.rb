# Unified user context builder for all channels (chat, digest, welcome, response).
# Replaces the separate ChatContextBuilder and DigestContextBuilder patterns
# with a single source of truth for user context.
#
# Usage:
#   UserContextBuilder.new(user:, channel: :chat, conversation: conv).build
#   UserContextBuilder.new(user:, channel: :welcome).build
#   UserContextBuilder.new(user:, channel: :digest).build
#
class UserContextBuilder
  def initialize(user:, channel:, conversation: nil)
    @user = user
    @channel = channel # :chat, :digest, :welcome, :response
    @conversation = conversation
    @membership = user.membership
    @profile = user.political_profile
  end

  def build
    sections = []
    sections << build_identity
    sections << build_districts if has_districts?
    sections << build_political_profile
    sections << build_essays
    sections << build_memories
    sections << build_channel_prefs

    # Channel-specific enrichments
    sections << build_reading_behavior if [:digest, :welcome].include?(@channel)
    sections << build_personalization_history if @channel == :digest
    sections << build_conversation_flags if @channel == :chat

    sections.compact.reject(&:blank?).join("\n\n")
  end

  # Build as a hash (for DigestContextBuilder compat)
  def build_hash
    {
      first_name: @user.first_name,
      full_name: @user.name,
      email: @user.email_address,
      membership_status: membership_status,
      days_since_signup: days_since_signup,
      city: @user.city,
      state: @user.state,
      districts: @user.districts,
      political_profile: @profile&.as_json,
      memories: build_memories_array,
      essays: build_essays_hash,
      supported_channels: build_channel_prefs_array("support"),
      opposed_channels: build_channel_prefs_array("oppose")
    }.reject { |_k, v| v.nil? || (v.respond_to?(:empty?) && v.empty?) }
  end

  private

  def build_identity
    parts = []
    parts << "Current date: #{Time.current.strftime('%B %d, %Y')}"
    parts << "Current time: #{Time.current.strftime('%I:%M %p %Z')}" if @channel == :chat
    parts << ""
    parts << "Name: #{@user.name}" if @user.name.present?

    if @user.address_1.present?
      address_parts = [@user.address_1]
      address_parts << @user.address_2 if @user.address_2.present?
      address_parts << [@user.city, @user.state].compact.join(", ")
      parts << "Address: #{address_parts.join(', ')}"
    elsif @user.city.present?
      parts << "Location: #{[@user.city, @user.state].compact.join(', ')}"
    end

    parts.join("\n")
  end

  def build_districts
    return nil unless has_districts?

    parts = ["## Districts"]

    location_parts = []
    location_parts << @user.county if @user.county.present?
    location_parts << @user.state if @user.state.present?
    location_parts << @user.country if @user.country.present? && @user.country != "US"
    parts << "Location: #{location_parts.join(', ')}" if location_parts.any?

    if @user.primary_district_type.present?
      primary_label = format_district_label(@user.primary_district_type)
      primary_line = "**Primary**: #{primary_label} #{@user.primary_district_code}"

      if @user.primary_district_type == "sf_supervisor" && @user.primary_district_code.present?
        supervisor_info = lookup_supervisor_info(@user.primary_district_code.to_i)
        primary_line += " (Supervisor: #{supervisor_info[:supervisor]})" if supervisor_info
      end
      parts << primary_line
    end

    districts = @user.districts
    districts.each do |key, value|
      next if key == @user.primary_district_type
      next if value.blank?
      parts << "#{format_district_label(key)}: #{value}"
    end

    parts.join("\n")
  end

  def build_political_profile
    parts = ["## Political Profile"]

    if @profile.present? && @profile.completeness_score > 0
      parts << "Profile completeness: #{@profile.completeness_score}%"
      parts << "Summary: #{@profile.profile_summary}" if @profile.profile_summary.present?
      parts << "Origin story: #{@profile.political_origin_story}" if @profile.political_origin_story.present?
      parts << "Goals: #{@profile.political_goals}" if @profile.political_goals.present?

      if @profile.issue_positions.present? && @profile.issue_positions.any?
        positions = @profile.issue_positions.map { |p| "#{p['issue']}: #{p['stance']}" }
        parts << "Key positions: #{positions.join('; ')}"
      end

      if @profile.admired_politicians.present? && @profile.admired_politicians.any?
        parts << "Admires: #{@profile.admired_politicians.map { |p| p['name'] }.join(', ')}"
      end

      if @profile.disliked_politicians.present? && @profile.disliked_politicians.any?
        parts << "Dislikes: #{@profile.disliked_politicians.map { |p| p['name'] }.join(', ')}"
      end
    else
      parts << "No political profile data yet."
    end

    parts.join("\n")
  end

  def build_essays
    return nil unless @membership

    essays = {}
    %i[why_join civic_issues grew_up civic_anger_story most_broken influential_leader].each do |field|
      value = @membership.send(field)
      essays[field] = value if value.present?
    end
    return nil if essays.empty?

    parts = ["## Application Essays"]
    essays.each do |field, value|
      label = field.to_s.titleize
      parts << "#{label}: #{value}"
    end
    parts.join("\n")
  end

  def build_memories
    memories = @user.memories.active.recent.limit(@channel == :chat ? 10 : 15)
    return nil unless memories.any?

    parts = ["## Things I Remember"]
    memories.each do |m|
      confidence = m.confidence >= 70 ? "" : " (uncertain)"
      parts << "- [#{m.memory_type}] #{m.content}#{confidence}"
    end
    parts.join("\n")
  end

  def build_channel_prefs
    supported = @user.channel_preferences.where(stance: "support").includes(:channel)
    opposed = @user.channel_preferences.where(stance: "oppose").includes(:channel)
    return nil if supported.empty? && opposed.empty?

    parts = ["## Issue Preferences"]
    if supported.any?
      parts << "Supports: #{supported.map { |p| p.channel.display_name }.join(', ')}"
    end
    if opposed.any?
      parts << "Opposes: #{opposed.map { |p| p.channel.display_name }.join(', ')}"
    end
    parts.join("\n")
  end

  def build_reading_behavior
    reads = @user.article_views.engaged.recent(14).includes(:post).limit(5)
    return nil unless reads.any?

    parts = ["## Recent Reading"]
    reads.each do |v|
      parts << "- #{v.post.title} (#{(Date.current - v.visited_at.to_date).to_i}d ago)"
    end
    parts.join("\n")
  end

  def build_personalization_history
    emails = @user.user_emails
      .where(email_type: "digest", status: "sent")
      .where.not(personal_references: {})
      .order(sent_at: :desc)
      .limit(3)
    return nil unless emails.any?

    parts = ["## Previous Personalization"]
    emails.each do |email|
      parts << "- #{email.sent_at&.strftime('%b %d')}: #{email.personal_references}"
    end
    parts.join("\n")
  end

  def build_conversation_flags
    return nil unless @conversation
    parts = []
    parts << "Verified member: #{@user.verified? ? 'Yes' : 'No'}"
    parts << "First conversation: #{@conversation.chat_messages.count <= 1 ? 'Yes' : 'No'}"
    parts.join("\n")
  end

  # --- Helpers ---

  def has_districts?
    (@user.districts.present? && @user.districts.any?) ||
      @user.supervisor_district.present?
  end

  def membership_status
    return "no_membership" unless @membership
    @membership.status
  end

  def days_since_signup
    (Date.current - @user.created_at.to_date).to_i
  end

  def build_memories_array
    @user.memories.active.high_confidence.recent.limit(15).map(&:to_context_string)
  end

  def build_essays_hash
    return {} unless @membership
    essays = {}
    %i[why_join civic_issues grew_up civic_anger_story most_broken influential_leader].each do |field|
      value = @membership.send(field)
      essays[field] = value if value.present?
    end
    essays
  end

  def build_channel_prefs_array(stance)
    @user.channel_preferences
      .where(stance: stance)
      .includes(:channel)
      .map { |p| { name: p.channel.display_name, confidence: p.confidence } }
  end

  def format_district_label(district_type)
    case district_type
    when "sf_supervisor" then "SF Supervisor District"
    when "oakland_city_council" then "Oakland City Council District"
    when "us_congress" then "US Congressional District"
    when "us_senate" then "US Senate"
    when /^(\w+)_assembly$/ then "#{$1.upcase} State Assembly"
    when /^(\w+)_senate$/ then "#{$1.upcase} State Senate"
    when /^(\w+)_county$/ then "#{$1.upcase} County"
    when "local" then "Local District"
    when "school_board" then "School Board"
    else district_type.to_s.titleize
    end
  end

  def lookup_supervisor_info(district_number)
    return nil unless district_number.present?
    csv_path = Rails.root.join("db", "data", "sf_supervisor_districts.csv")
    return nil unless File.exist?(csv_path)

    CSV.foreach(csv_path, headers: true) do |row|
      if row["sup_dist_num"].to_i == district_number.to_i
        return {
          district: row["sup_dist_num"].to_i,
          supervisor: row["sup_name"],
          name: row["sup_dist_name"]
        }
      end
    end
    nil
  rescue => e
    Rails.logger.error("Failed to lookup supervisor info: #{e.message}")
    nil
  end
end
