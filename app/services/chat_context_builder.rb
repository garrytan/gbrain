class ChatContextBuilder
  def initialize(user:, conversation:)
    @user = user
    @conversation = conversation
  end

  def build_user_context
    parts = []

    # Current date/time context
    parts << "Current date: #{Time.current.strftime('%B %d, %Y')}"
    parts << "Current time: #{Time.current.strftime('%I:%M %p %Z')}"
    parts << ""

    parts << "Name: #{@user.name}" if @user.name.present?

    # Address info
    if @user.address_1.present?
      address_parts = [@user.address_1]
      address_parts << @user.address_2 if @user.address_2.present?
      address_parts << [@user.city, @user.state].compact.join(", ")
      parts << "Address on file: #{address_parts.join(', ')}"
    end

    # Location and district information
    if @user.districts.present? && @user.districts.any?
      parts << ""
      parts << "## Districts"

      # County/state context
      location_parts = []
      location_parts << @user.county if @user.county.present?
      location_parts << @user.state if @user.state.present?
      location_parts << @user.country if @user.country.present? && @user.country != "US"
      parts << "Location: #{location_parts.join(', ')}" if location_parts.any?

      # Primary district with supervisor info for SF
      if @user.primary_district_type.present?
        primary_label = format_district_label(@user.primary_district_type)
        primary_line = "**Primary**: #{primary_label} #{@user.primary_district_code}"

        # Add current supervisor for SF districts
        if @user.primary_district_type == "sf_supervisor" && @user.primary_district_code.present?
          supervisor_info = lookup_supervisor_info(@user.primary_district_code.to_i)
          primary_line += " (Supervisor: #{supervisor_info[:supervisor]})" if supervisor_info
        end
        parts << primary_line
      end

      # All other districts
      districts = @user.districts
      districts.each do |key, value|
        next if key == @user.primary_district_type  # Already shown as primary
        next if value.blank?

        label = format_district_label(key)
        parts << "#{label}: #{value}"
      end

    elsif @user.supervisor_district.present?
      # Legacy fallback for users with only supervisor_district
      supervisor_info = lookup_supervisor_info(@user.supervisor_district)
      if supervisor_info
        parts << "SF Supervisor District: #{@user.supervisor_district} - Current Supervisor: #{supervisor_info[:supervisor]}"
      else
        parts << "SF Supervisor District: #{@user.supervisor_district}"
      end
    elsif @user.zip_code.present?
      parts << "ZIP code: #{@user.zip_code} (district not yet confirmed - ask for their address)"
    else
      parts << "District: Not yet determined (ask for their address)"
    end

    parts << "Member: #{@user.member? ? 'Yes' : 'No'}"
    parts << "First conversation: #{(@conversation.message_count || 0) <= 1 ? 'Yes' : 'No'}"

    # Political profile context
    profile_context = build_profile_context
    parts << profile_context if profile_context.present?

    # Application essays (from membership)
    essays_context = build_essays_context
    parts << essays_context if essays_context.present?

    # Channel preferences (what issues they care about)
    channel_prefs_context = build_channel_prefs_context
    parts << channel_prefs_context if channel_prefs_context.present?

    # Election context
    election_context = build_election_context
    parts << election_context if election_context.present?

    parts.join("\n")
  end

  def build_profile_context
    profile = @user.political_profile
    memories = @user.memories.active.order(confidence: :desc, created_at: :desc)

    parts = ["\n## Political Profile"]

    if profile.present? && profile.completeness_score > 0
      parts << "Profile completeness: #{profile.completeness_score}%"

      if profile.profile_summary.present?
        parts << "Summary: #{profile.profile_summary}"
      end

      if profile.political_origin_story.present?
        parts << "Origin story: #{profile.political_origin_story}"
      end

      if profile.political_goals.present?
        parts << "Goals: #{profile.political_goals}"
      end

      if profile.issue_positions.present? && profile.issue_positions.any?
        positions = profile.issue_positions.map { |p| "#{p['issue']}: #{p['stance']}" }
        parts << "Key positions: #{positions.join('; ')}"
      end

      if profile.admired_politicians.present? && profile.admired_politicians.any?
        names = profile.admired_politicians.map { |p| p['name'] }
        parts << "Admires: #{names.join(', ')}"
      end

      if profile.disliked_politicians.present? && profile.disliked_politicians.any?
        names = profile.disliked_politicians.map { |p| p['name'] }
        parts << "Dislikes: #{names.join(', ')}"
      end
    else
      parts << "Profile completeness: 0% - You don't know anything about this user's political views yet."
      parts << "This is NOT a technical issue - you just haven't learned about them yet."
    end

    # Include memories
    if memories.any?
      parts << "\nThings you remember about this user:"
      memories.each do |m|
        confidence = m.confidence >= 70 ? "" : " (uncertain)"
        parts << "- [#{m.memory_type}] #{m.content}#{confidence}"
      end
    else
      parts << "\nNo memories stored yet - save insights as you learn about them."
    end

    # Follow-up prompts from previous conversations
    follow_ups = @user.follow_ups.for_chat.limit(3)
    if follow_ups.any?
      parts << "\nFollow-up questions from previous conversations (weave one in naturally):"
      follow_ups.each { |f| parts << "- #{f.to_context_string}" }
      follow_ups.update_all(status: "surfaced_in_chat", surfaced_at: Time.current)
    end

    # Suggest next profile question if incomplete
    if profile.blank? || profile.completeness_score < 80
      next_q = profile&.next_question || "What got you into politics in the first place?"
      parts << "\nSuggested question to ask (when natural): \"#{next_q}\""
    end

    parts.join("\n")
  end

  # Application essays from membership — huge for personalization
  def build_essays_context
    membership = @user.membership
    return nil unless membership

    essays = {}
    %i[why_join civic_issues grew_up civic_anger_story most_broken influential_leader].each do |field|
      value = membership.send(field)
      essays[field] = value if value.present?
    end
    return nil if essays.empty?

    parts = ["\n## Application Essays"]
    essays.each do |field, value|
      parts << "#{field.to_s.titleize}: #{value}"
    end
    parts.join("\n")
  end

  # Channel preferences — what issues the user supports or opposes
  def build_channel_prefs_context
    supported = @user.channel_preferences.where(stance: "support").includes(:channel)
    opposed = @user.channel_preferences.where(stance: "oppose").includes(:channel)
    return nil if supported.empty? && opposed.empty?

    parts = ["\n## Issue Preferences"]
    parts << "Supports: #{supported.map { |p| p.channel.display_name }.join(', ')}" if supported.any?
    parts << "Opposes: #{opposed.map { |p| p.channel.display_name }.join(', ')}" if opposed.any?
    parts.join("\n")
  end

  # Election context — inject when an election is within 30 days
  def build_election_context
    election = Election.upcoming.first
    return nil unless election && @user.districts.present?
    return nil unless election.date <= 60.days.from_now.to_date

    return nil unless Race.for_user_ballot(election, @user).any? ||
      election.ballot_measures.where.not(gl_position: :no_position).any?

    "\n## Upcoming Election\n" + election.to_prompt_text(user: @user)
  end

  # Build the greeting instruction based on user state
  def build_greeting_instruction
    if @user.supervisor_district.present? || (@user.primary_district_type.present? && @user.primary_district_code.present?)
      "[System: User just opened a new chat. They already have their address and district on file (see User Context). Welcome them back briefly with their district info, then ask ONE specific question to learn about them (what brought them here, what issues matter to them, etc.). End with a **bold question**.]"
    elsif @user.address_1.present? && user_in_sf?
      # User in SF with address but no district - we need their district for local races
      "[System: User just opened a new chat. They're in San Francisco but we couldn't determine their supervisor district from their address. Welcome them briefly and ask for their nearest cross streets or a more specific address so we can figure out their district. End with a **bold question**.]"
    elsif @user.address_1.present?
      # User outside SF with address - don't obsess over districts
      "[System: User just opened a new chat. They have an address on file (see User Context) but they're outside San Francisco. Welcome them briefly, acknowledge their location, and ask what brought them to Garry's List or what issues they care about. Don't ask about districts or addresses - just engage with them. End with a **bold question**.]"
    else
      "[System: User just opened the chat for the first time. Give a brief welcome (2-3 sentences about what you can help with), then ask for their address or nearest cross streets. ONE question only - don't also ask what brought them here yet. End with: **What's your address or nearest cross streets?**]"
    end
  end

  # Format district type into a human-readable label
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

  # Look up current supervisor from database (not Claude's potentially stale training data)
  def lookup_supervisor_info(district_number)
    return nil unless district_number.present?

    # Load supervisor data from CSV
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

  # Check if user is in San Francisco (where we need district info)
  def user_in_sf?
    return false unless @user.city.present?
    @user.city.downcase.include?("san francisco") || @user.city.downcase == "sf"
  end
end
