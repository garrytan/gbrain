# Clusters confirmed event attendees into introduction groups and generates
# warm introductions for each member.
#
# Two-phase LLM pipeline:
#
#   ┌──────────────────────────────────────────┐
#   │ Phase 1: CLUSTER (one LLM call)          │
#   │  Compact profiles (~100 tokens/person)   │
#   │  → group assignments + themes + topics   │
#   └──────────────┬───────────────────────────┘
#                  │
#   ┌──────────────▼───────────────────────────┐
#   │ Phase 2: SUMMARIZE (per-group LLM calls) │
#   │  Full profiles for each group's members  │
#   │  → warm intro summaries                  │
#   └──────────────────────────────────────────┘
#
class YouShouldMeetService
  include VerboseLogging
  include UserProfileFormatter

  def initialize(event:, verbose: false)
    @event = event
    @llm = LlmClient.new(adapter: AnthropicAdapter.new(model: AnthropicAdapter::MODEL_SONNET))
    self.verbose_logging = verbose
  end

  MAX_CLUSTERING_ATTEMPTS = 3

  def generate!
    attendees = load_attendees
    log "Loaded #{attendees.size} confirmed attendees"
    return if attendees.empty?

    # Clean slate
    @event.event_meeting_groups.destroy_all

    # Phase 1: Cluster with compact profiles
    log "Phase 1: Clustering #{attendees.size} attendees..."
    update_progress("Clustering #{attendees.size} attendees...")
    groups_data = cluster_attendees(attendees)
    unless groups_data
      log "Phase 1 returned no groups"
      return
    end
    log "Phase 1 complete: #{groups_data.size} groups"

    # Validation + repair loop
    attendee_ids = Set.new(attendees.map(&:id))
    groups_data = validate_and_repair(groups_data, attendees, attendee_ids)

    # Phase 2: Summarize per group with full profiles
    @event.update!(you_should_meet_status: "generating")
    log "Phase 2: Generating introductions for #{groups_data.size} groups..."
    update_progress("Generating introductions for #{groups_data.size} groups...")
    groups_data = summarize_groups(groups_data, attendees)
    log "Phase 2 complete"

    # Persist
    persist_groups!(groups_data, attendees)

    @event.reload
    @event.update!(you_should_meet_generated_at: Time.current, you_should_meet_status: "ready", you_should_meet_progress: nil)
    log "Done! #{@event.event_meeting_groups.count} groups, #{@event.event_meeting_emails.count} emails created"
  rescue => e
    @event.update!(you_should_meet_status: "failed", you_should_meet_progress: "Failed: #{e.message.truncate(200)}")
    raise
  end

  private

  def load_attendees
    User.joins(event_invitations: :event)
      .where(event_invitations: { event_id: @event.id, status: "confirmed" })
      .includes(:membership, :applicant_screening, :political_profile, :action_groups, :memories)
  end

  def cluster_attendees(attendees)
    profiles_text = attendees.map { |u| format_profile_compact(u) }.join("\n\n")
    prompt = build_clustering_prompt(profiles_text, attendees.size)

    # Stream to keep connection alive for large prompts (252+ attendees)
    response = @llm.chat(
      messages: [{ role: :user, content: prompt }],
      system: clustering_system_prompt,
      tools: [CLUSTER_TOOL],
      tool_choice: { type: "tool", name: "cluster_attendees" },
      max_tokens: 16384,
      stream: true
    ) { |_chunk| } # no-op block; streaming keeps connection alive

    tool_use = response[:tool_use]&.first
    return nil unless tool_use
    input = tool_use[:input]
    input.is_a?(Hash) ? input["groups"] || input[:groups] : nil
  end

  PHASE2_CONCURRENCY = 5

  def summarize_groups(groups_data, attendees)
    attendees_by_id = attendees.index_by(&:id)
    results = Array.new(groups_data.size)
    mutex = Mutex.new

    groups_data.each_slice(PHASE2_CONCURRENCY).with_index do |batch, batch_idx|
      threads = batch.each_with_index.map do |gd, i|
        global_idx = batch_idx * PHASE2_CONCURRENCY + i
        Thread.new do
          result = summarize_single_group(gd, attendees_by_id)
          mutex.synchronize { results[global_idx] = result }
        end
      end
      threads.each(&:join)
      log "  Batch #{batch_idx + 1} complete (#{[((batch_idx + 1) * PHASE2_CONCURRENCY), groups_data.size].min}/#{groups_data.size} groups)"
    end

    results
  end

  def summarize_single_group(gd, attendees_by_id)
    group_name = gd["name"] || gd[:name]
    user_ids = (gd["user_ids"] || gd[:user_ids] || []).map(&:to_i)
    group_users = user_ids.filter_map { |id| attendees_by_id[id] }

    if group_users.empty?
      log "  Skipping group '#{group_name}' — no valid users"
      return gd
    end

    profiles_text = group_users.map { |u| format_profile_full(u) }.join("\n\n")
    # Each thread gets its own LLM client to avoid connection sharing
    llm = LlmClient.new(adapter: AnthropicAdapter.new(model: AnthropicAdapter::MODEL_SONNET))
    summaries = generate_summaries_with_llm(llm, profiles_text, gd)

    if summaries
      gd.merge("member_profiles" => summaries)
    else
      log "  Summary failed for group '#{group_name}', using fallback profiles"
      fallback = group_users.map { |u| { "user_id" => u.id, "name" => u.name, "summary" => "" } }
      gd.merge("member_profiles" => fallback)
    end
  end

  def generate_summaries(profiles_text, group_data)
    generate_summaries_with_llm(@llm, profiles_text, group_data)
  end

  def generate_summaries_with_llm(llm, profiles_text, group_data)
    prompt = build_summary_prompt(profiles_text, group_data)

    response = llm.chat(
      messages: [{ role: :user, content: prompt }],
      tools: [SUMMARY_TOOL],
      tool_choice: { type: "tool", name: "write_introductions" },
      max_tokens: 4096,
      stream: true
    ) { |_chunk| }

    tool_use = response[:tool_use]&.first
    return nil unless tool_use
    input = tool_use[:input]
    input.is_a?(Hash) ? input["member_profiles"] || input[:member_profiles] : nil
  end

  def persist_groups!(groups_data, attendees)
    attendee_ids = Set.new(attendees.map(&:id))

    groups_data.each_with_index do |gd, i|
      group = @event.event_meeting_groups.create!(
        name: gd["name"] || gd[:name],
        connection_theme: gd["connection_theme"] || gd[:connection_theme],
        talking_points: gd["talking_points"] || gd[:talking_points] || [],
        member_profiles: gd["member_profiles"] || gd[:member_profiles] || [],
        position: i
      )

      member_profiles = gd["member_profiles"] || gd[:member_profiles] || []
      member_profiles.each do |mp|
        user_id = (mp["user_id"] || mp[:user_id]).to_i
        next unless attendee_ids.include?(user_id)

        @event.event_meeting_emails.create!(
          event_meeting_group: group,
          user_id: user_id,
          subject: "People you should meet at #{@event.name}",
          status: "draft"
        )
      end
    end
  end

  # ── Validation + repair ──

  def update_progress(message)
    @event.update_column(:you_should_meet_progress, message)
  end

  def validate_and_repair(groups_data, attendees, attendee_ids)
    MAX_CLUSTERING_ATTEMPTS.times do |attempt|
      result = validate_clustering(groups_data, attendee_ids)

      if result[:valid]
        log "Validation passed (attempt #{attempt + 1}/#{MAX_CLUSTERING_ATTEMPTS})"
        return groups_data
      end

      error_summary = format_error_summary(result[:errors])
      log "Validation failed (attempt #{attempt + 1}/#{MAX_CLUSTERING_ATTEMPTS}): #{error_summary}"

      # Last attempt — apply deterministic fixes
      if attempt == MAX_CLUSTERING_ATTEMPTS - 1
        log "Max attempts reached, applying programmatic fixes"
        update_progress("Applying automatic fixes: #{error_summary}")
        return apply_programmatic_fixes(groups_data, attendee_ids)
      end

      # Try LLM repair
      @event.update!(you_should_meet_status: "validating")
      update_progress("Validating clusters (attempt #{attempt + 2}/#{MAX_CLUSTERING_ATTEMPTS}): #{error_summary}")
      repaired = repair_clustering(groups_data, attendees, result[:errors])

      unless repaired
        log "Repair returned no groups, applying programmatic fixes"
        return apply_programmatic_fixes(groups_data, attendee_ids)
      end
      groups_data = repaired
    end

    groups_data
  end

  def validate_clustering(groups_data, attendee_ids)
    errors = {}
    all_assigned = []

    groups_data.each do |gd|
      user_ids = (gd["user_ids"] || gd[:user_ids] || []).map(&:to_i)
      all_assigned.concat(user_ids)
    end

    assigned_set = Set.new(all_assigned)

    # Missing attendees — in attendee list but not assigned to any group
    missing = attendee_ids - assigned_set
    errors[:missing] = missing.to_a if missing.any?

    # Duplicates — assigned to more than one group
    seen = Set.new
    duplicates = Set.new
    all_assigned.each do |id|
      duplicates.add(id) unless seen.add?(id)
    end
    errors[:duplicates] = duplicates.to_a if duplicates.any?

    # Hallucinated IDs — not in attendee list
    hallucinated = assigned_set - attendee_ids
    errors[:hallucinated] = hallucinated.to_a if hallucinated.any?

    # Size violations
    undersized = []
    oversized = []
    groups_data.each_with_index do |gd, i|
      user_ids = (gd["user_ids"] || gd[:user_ids] || []).map(&:to_i)
      valid_ids = user_ids.select { |id| attendee_ids.include?(id) }
      name = gd["name"] || gd[:name] || "Group #{i + 1}"
      undersized << { name: name, size: valid_ids.size } if valid_ids.size < 3
      oversized << { name: name, size: valid_ids.size } if valid_ids.size > 12
    end
    errors[:undersized] = undersized if undersized.any?
    errors[:oversized] = oversized if oversized.any?

    { valid: errors.empty?, errors: errors }
  end

  def repair_clustering(groups_data, attendees, errors)
    prompt = build_repair_prompt(groups_data, attendees, errors)

    response = @llm.chat(
      messages: [{ role: :user, content: prompt }],
      system: clustering_system_prompt,
      tools: [CLUSTER_TOOL],
      tool_choice: { type: "tool", name: "cluster_attendees" },
      max_tokens: 16384,
      stream: true
    ) { |_chunk| }

    tool_use = response[:tool_use]&.first
    return nil unless tool_use
    input = tool_use[:input]
    input.is_a?(Hash) ? input["groups"] || input[:groups] : nil
  end

  def build_repair_prompt(groups_data, attendees, errors)
    profiles_text = attendees.map { |u| format_profile_compact(u) }.join("\n\n")
    error_report = build_error_report(errors)

    <<~PROMPT
      You previously clustered #{attendees.size} attendees into groups, but there were errors.

      ERRORS FOUND:
      #{error_report}

      PREVIOUS GROUPING (JSON):
      #{groups_data.to_json}

      INSTRUCTIONS:
      - Fix ONLY the errors listed above
      - Keep good groupings intact — don't reshuffle everyone
      - Every attendee must appear in exactly one group
      - Groups should have 5-10 members each
      - Do not invent user IDs — only use IDs from the attendee list below

      ATTENDEE PROFILES:

      #{profiles_text}
    PROMPT
  end

  def build_error_report(errors)
    parts = []
    parts << "- Missing attendees (not assigned to any group): #{errors[:missing].join(", ")}" if errors[:missing]
    parts << "- Duplicate attendees (in multiple groups): #{errors[:duplicates].join(", ")}" if errors[:duplicates]
    parts << "- Hallucinated IDs (not real attendees): #{errors[:hallucinated].join(", ")}" if errors[:hallucinated]
    if errors[:undersized]
      errors[:undersized].each { |g| parts << "- Undersized group '#{g[:name]}' has only #{g[:size]} members (minimum 3)" }
    end
    if errors[:oversized]
      errors[:oversized].each { |g| parts << "- Oversized group '#{g[:name]}' has #{g[:size]} members (maximum 12)" }
    end
    parts.join("\n")
  end

  def apply_programmatic_fixes(groups_data, attendee_ids)
    # Work with a deep copy
    fixed = groups_data.map { |gd| gd.dup.merge("user_ids" => (gd["user_ids"] || gd[:user_ids] || []).map(&:to_i).dup) }

    # 1. Strip hallucinated IDs
    fixed.each do |gd|
      gd["user_ids"].select! { |id| attendee_ids.include?(id) }
    end

    # 2. Deduplicate (keep first occurrence)
    seen = Set.new
    fixed.each do |gd|
      gd["user_ids"].select! { |id| seen.add?(id) }
    end

    # 3. Remove empty groups
    fixed.reject! { |gd| gd["user_ids"].empty? }

    # 4. Distribute missing attendees round-robin into smallest groups
    assigned = Set.new(fixed.flat_map { |gd| gd["user_ids"] })
    missing = (attendee_ids - assigned).to_a

    if missing.any? && fixed.any?
      missing.each do |id|
        smallest = fixed.min_by { |gd| gd["user_ids"].size }
        smallest["user_ids"] << id
      end
      log "Programmatic fix: distributed #{missing.size} missing attendees"
    end

    log "Programmatic fix complete: #{fixed.size} groups, #{fixed.sum { |gd| gd["user_ids"].size }} attendees"
    fixed
  end

  def format_error_summary(errors)
    parts = []
    parts << "#{errors[:missing].size} missing" if errors[:missing]
    parts << "#{errors[:duplicates].size} duplicates" if errors[:duplicates]
    parts << "#{errors[:hallucinated].size} hallucinated" if errors[:hallucinated]
    parts << "#{errors[:undersized].size} undersized" if errors[:undersized]
    parts << "#{errors[:oversized].size} oversized" if errors[:oversized]
    parts.join(", ")
  end

  # ── Prompt builders ──

  def clustering_system_prompt
    <<~SYSTEM
      You are an expert event organizer who creates introduction groups for civic engagement events.
      Your goal is to cluster attendees into groups of 5-10 people who would have the most interesting
      conversations together. Prioritize:
      1. Shared action verbs — people who want to DO similar things (build, reform, organize, fund)
      2. Complementary expertise — mix practitioners with advocates, funders with builders
      3. Geographic proximity — people in the same city/area when possible
      4. Specific shared interests — not generic "civic engagement" but specific issues they care about
    SYSTEM
  end

  def build_clustering_prompt(profiles_text, attendee_count)
    target_groups = (attendee_count / 7.0).ceil
    <<~PROMPT
      Here are #{attendee_count} confirmed attendees for an upcoming event. Cluster them into approximately
      #{target_groups} groups of 5-10 people each. Every attendee must appear in exactly one group.

      For each group, provide:
      - A short, specific name (not generic like "Group 1" — something like "The Housing Builders" or "East Bay Education Reformers")
      - A connection_theme explaining WHY these people should meet (be specific about what they share)
      - 3-5 talking_points that are specific and provocative conversation starters (reference actual shared interests)
      - The user_ids of members in this group

      ATTENDEE PROFILES:

      #{profiles_text}
    PROMPT
  end

  def build_summary_prompt(profiles_text, group_data)
    group_name = group_data["name"] || group_data[:name]
    connection_theme = group_data["connection_theme"] || group_data[:connection_theme]
    <<~PROMPT
      You are writing warm introductions for members of the group "#{group_name}".
      Connection theme: #{connection_theme}

      For each person, write a 2-3 sentence warm introduction that:
      - Highlights what makes them interesting and relevant to THIS group
      - Mentions specific things they care about or have done
      - Makes other group members want to talk to them

      Write in a warm, direct tone — like a friend introducing people at a party.

      MEMBER PROFILES:

      #{profiles_text}
    PROMPT
  end

  # ── Tool schemas ──

  CLUSTER_TOOL = {
    name: "cluster_attendees",
    description: "Cluster event attendees into introduction groups",
    input_schema: {
      type: "object",
      properties: {
        groups: {
          type: "array",
          items: {
            type: "object",
            properties: {
              name: { type: "string", description: "Short descriptive group name (e.g. 'The Housing Builders')" },
              connection_theme: { type: "string", description: "Why these people should meet — be specific" },
              talking_points: {
                type: "array",
                items: { type: "string" },
                description: "3-5 specific, provocative conversation starters"
              },
              user_ids: {
                type: "array",
                items: { type: "integer" },
                description: "User IDs of members in this group"
              }
            },
            required: %w[name connection_theme talking_points user_ids]
          }
        }
      },
      required: ["groups"]
    }
  }.freeze

  SUMMARY_TOOL = {
    name: "write_introductions",
    description: "Write warm introduction summaries for group members",
    input_schema: {
      type: "object",
      properties: {
        member_profiles: {
          type: "array",
          items: {
            type: "object",
            properties: {
              user_id: { type: "integer" },
              name: { type: "string" },
              summary: { type: "string", description: "2-3 sentence warm introduction" }
            },
            required: %w[user_id name summary]
          }
        }
      },
      required: ["member_profiles"]
    }
  }.freeze
end
