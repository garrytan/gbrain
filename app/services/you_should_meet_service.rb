# Clusters confirmed event attendees into introduction groups and generates
# warm introductions for each member.
#
# Hybrid LLM + embedding pipeline (k-LLMmeans inspired):
#
#   ┌──────────────────────────────────────────────┐
#   │ Phase 1a: DEFINE THEMES (one Sonnet call)    │
#   │  All compact profiles → Sonnet               │
#   │  → group names + themes + description        │
#   │  NO user_ids — LLM only does creative work   │
#   │                                              │
#   │  Validate theme distinctness via embedding    │
#   │  cosine distances. Merge + re-ask if too      │
#   │  similar. (max 3 tries)                      │
#   └──────────────────┬───────────────────────────┘
#                      │ theme_embeddings passed down
#   ┌──────────────────▼───────────────────────────┐
#   │ Phase 1b: EMBED + ASSIGN (no LLM)           │
#   │  EmbeddingService.embed_batch(profiles)      │
#   │  → persist to users.profile_embedding        │
#   │  Cosine similarity → assign each attendee    │
#   │  to nearest group. 100% reliable.            │
#   │  Absorb stragglers (≤3) into nearest group   │
#   │  Split oversized groups into sub-groups      │
#   └──────────────────┬───────────────────────────┘
#                      │
#   ┌──────────────────▼───────────────────────────┐
#   │ Phase 2: SUMMARIZE + TALKING POINTS          │
#   │  Per-group concurrent Sonnet calls           │
#   │  → member_profiles + talking_points          │
#   └──────────────────────────────────────────────┘
#
class YouShouldMeetService
  include VerboseLogging
  include UserProfileFormatter
  include YsmPrompts
  include YsmGroupBalancer

  def initialize(event:, verbose: false)
    @event = event
    @group_size = event.ysm_group_size || 8
    @custom_instructions = event.ysm_custom_instructions.presence
    @llm = LlmClient.new(adapter: AnthropicAdapter.new(model: AnthropicAdapter::MODEL_SONNET))
    self.verbose_logging = verbose
  end

  def generate!
    log "YouShouldMeetService starting for event=#{@event.id} (#{@event.name})"
    attendees = load_attendees
    log "Loaded #{attendees.size} confirmed attendees"
    if attendees.empty?
      @event.update!(you_should_meet_status: "idle", you_should_meet_progress: "No confirmed attendees found")
      return
    end

    # Phase 1a: Define themes (LLM creative work, no user_ids)
    log "Phase 1a: Defining themes for #{attendees.size} attendees..."
    update_progress("Defining group themes for #{attendees.size} attendees...")
    theme_result = define_themes(attendees)
    unless theme_result
      log "Phase 1a returned no themes"
      return
    end
    log "Phase 1a complete: #{theme_result[:groups].size} themes defined"

    # Phase 1b: Embed + assign (algorithmic, no LLM)
    log "Phase 1b: Embedding and assigning #{attendees.size} attendees..."
    groups_data = embed_and_assign(attendees, theme_result[:groups], theme_result[:theme_embeddings])

    # Phase 1 succeeded — safe to destroy old groups
    @event.event_meeting_groups.destroy_all

    # Phase 2: Summarize + talking points per group
    @phase2_warnings = Concurrent::Array.new
    @event.update!(you_should_meet_status: "generating")
    log "Phase 2: Generating introductions for #{groups_data.size} groups..."
    update_progress("Generating introductions for #{groups_data.size} groups...")
    groups_data = summarize_groups(groups_data, attendees)
    log "Phase 2 complete"

    # Persist
    persist_groups!(groups_data, attendees)

    @event.reload
    progress = @phase2_warnings.any? ? "Warnings: #{@phase2_warnings.first(3).join('; ').truncate(250)}" : nil
    @event.update!(you_should_meet_generated_at: Time.current, you_should_meet_status: "ready", you_should_meet_progress: progress)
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

  PHASE2_CONCURRENCY = 5

  def summarize_groups(groups_data, attendees)
    attendees_by_id = attendees.index_by(&:id)
    results = Array.new(groups_data.size)
    mutex = Mutex.new

    groups_data.each_slice(PHASE2_CONCURRENCY).with_index do |batch, batch_idx|
      batch_start = Process.clock_gettime(Process::CLOCK_MONOTONIC)
      threads = batch.each_with_index.map do |gd, i|
        global_idx = batch_idx * PHASE2_CONCURRENCY + i
        Thread.new do
          begin
            result = summarize_single_group(gd, attendees_by_id)
            mutex.synchronize { results[global_idx] = result }
          rescue => e
            group_name = gd["name"] || gd[:name]
            log "  Phase 2 error for '#{group_name}': #{e.class} - #{e.message}"
            @phase2_warnings << "Group '#{group_name}': #{e.class} - #{e.message}"
            user_ids = (gd["user_ids"] || []).map(&:to_i)
            fallback_profiles = user_ids.filter_map { |id| attendees_by_id[id] }
              .map { |u| { "user_id" => u.id, "name" => u.name, "tagline" => "", "summary" => "" } }
            fallback_gd = gd.merge("member_profiles" => fallback_profiles, "talking_points" => [])
            mutex.synchronize { results[global_idx] = fallback_gd }
          end
        end
      end
      threads.each(&:join)
      batch_elapsed = (Process.clock_gettime(Process::CLOCK_MONOTONIC) - batch_start).round(1)
      log "  Batch #{batch_idx + 1} complete in #{batch_elapsed}s (#{[((batch_idx + 1) * PHASE2_CONCURRENCY), groups_data.size].min}/#{groups_data.size} groups)"
    end

    results
  end

  def summarize_single_group(gd, attendees_by_id)
    group_name = gd["name"] || gd[:name]
    user_ids = (gd["user_ids"] || gd[:user_ids] || []).map(&:to_i)
    group_users = user_ids.filter_map { |id| attendees_by_id[id] }

    if group_users.empty?
      log "  WARNING: Group '#{group_name}' has #{user_ids.size} user_ids but 0 resolved users. IDs: #{user_ids.inspect}"
      @phase2_warnings << "Group '#{group_name}': #{user_ids.size} user_ids, 0 resolved" if @phase2_warnings
      return gd.merge("member_profiles" => [], "talking_points" => [])
    end

    profiles_text = group_users.map { |u| format_profile_full(u) }.join("\n\n")
    # Each thread gets its own LLM client to avoid connection sharing
    llm = LlmClient.new(adapter: AnthropicAdapter.new(model: AnthropicAdapter::MODEL_SONNET))
    result = generate_summaries_with_llm(llm, profiles_text, gd)

    if result && result[:member_profiles].present?
      gd.merge(
        "member_profiles" => result[:member_profiles],
        "talking_points" => result[:talking_points] || gd["talking_points"] || []
      )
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
    return nil unless input.is_a?(Hash)

    {
      member_profiles: parse_array(input["member_profiles"] || input[:member_profiles]),
      talking_points: parse_array(input["talking_points"] || input[:talking_points])
    }
  end

  def persist_groups!(groups_data, attendees)
    attendee_ids = Set.new(attendees.map(&:id))

    groups_data.each_with_index do |gd, i|
      member_profiles = parse_array(gd["member_profiles"] || gd[:member_profiles])
      talking_points = parse_array(gd["talking_points"] || gd[:talking_points])

      user_ids = gd["user_ids"] || gd[:user_ids] || []
      if user_ids.any? && member_profiles.empty?
        msg = "Group '#{gd['name'] || gd[:name]}': #{user_ids.size} user_ids, 0 member_profiles"
        log "WARNING: #{msg}"
        @phase2_warnings << msg if @phase2_warnings
      end

      group = @event.event_meeting_groups.create!(
        name: gd["name"] || gd[:name],
        connection_theme: gd["connection_theme"] || gd[:connection_theme],
        talking_points: talking_points,
        member_profiles: member_profiles,
        position: i,
        meeting_area: i % 31
      )

      member_profiles.each do |mp|
        user_id = mp_user_id(mp)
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

  def mp_user_id(mp)
    (mp["user_id"] || mp[:user_id]).to_i
  end

  # Parse a value that should be an Array but might be a JSON string (double-serialized)
  def parse_array(val)
    return [] if val.blank?
    return val if val.is_a?(Array)
    return JSON.parse(val) if val.is_a?(String)
    []
  rescue JSON::ParserError
    []
  end

  def update_progress(message)
    @event.update_column(:you_should_meet_progress, message)
  end

  # ── YsmGroupBalancer logging bridge ──

  def balance_log(msg)
    log(msg)
  end

  # ── Embed + Assign (Phase 1b) ──
  #
  # Embeds attendee profiles, assigns each to nearest theme group by cosine distance,
  # rebalances to enforce size constraints, persists embeddings to users.profile_embedding.
  #
  # Returns groups_data with user_ids injected.

  def embed_and_assign(attendees, groups, theme_embeddings)
    # Build profile texts with blank guard (9A)
    profile_texts = attendees.map do |u|
      text = format_profile_compact(u)
      text.present? ? text : "#{u.name} (ID:#{u.id})"
    end

    # Embed all attendee profiles
    log "Phase 1b: Embedding #{attendees.size} profiles..."
    update_progress("Embedding #{attendees.size} profiles...")
    attendee_embeddings = EmbeddingService.embed_batch(profile_texts)

    unless attendee_embeddings && attendee_embeddings.size == attendees.size
      raise "EmbeddingService.embed_batch returned #{attendee_embeddings&.size || 'nil'} embeddings for #{attendees.size} attendees"
    end

    # Persist embeddings to users.profile_embedding (11)
    attendees.each_with_index do |user, i|
      user.update_column(:profile_embedding, attendee_embeddings[i]) if attendee_embeddings[i]
    end
    log "Phase 1b: Persisted #{attendee_embeddings.compact.size} embeddings to users.profile_embedding"

    # Use provided theme_embeddings or compute fresh
    if theme_embeddings.nil? || theme_embeddings.size != groups.size
      log "Phase 1b: Computing theme embeddings (not reused from validation)"
      theme_texts = groups.map { |g| g["description_for_matching"] || g[:description_for_matching] || "" }
      theme_embeddings = EmbeddingService.embed_batch(theme_texts)
    end

    unless theme_embeddings && theme_embeddings.size == groups.size
      raise "EmbeddingService.embed_batch returned #{theme_embeddings&.size || 'nil'} theme embeddings for #{groups.size} groups"
    end

    # Assign each attendee to nearest group by cosine distance
    assignments = attendees.each_with_index.map do |user, i|
      distances = theme_embeddings.map { |te| cosine_distance(attendee_embeddings[i], te) }
      best_idx = distances.each_with_index.min_by(&:first).last
      { user_id: user.id, group_idx: best_idx, distances: distances }
    end

    # Build groups_data with user_ids
    groups_data = groups.map { |g| g.dup.merge("user_ids" => []) }
    assignments.each { |a| groups_data[a[:group_idx]]["user_ids"] << a[:user_id] }

    # Log initial assignment sizes
    groups_data.each { |gd| log "  #{gd['name']}: #{gd['user_ids'].size} members" }

    # Balance groups: absorb stragglers, split oversized, drop empties
    min_size = [@group_size - 2, 2].max
    max_size = @group_size + 4
    split_and_absorb!(assignments, groups_data, min_size: min_size, max_size: max_size, target_size: @group_size, absorb_threshold: 3)

    # Size assertions
    groups_data.each do |gd|
      size = gd["user_ids"].size
      name = gd["name"]
      log "WARNING: Group '#{name}' has #{size} members (max: #{max_size})" if size > max_size
    end

    log "Phase 1b complete: #{groups_data.size} groups, #{groups_data.sum { |g| g['user_ids'].size }} attendees assigned"
    groups_data
  end

  # ── Theme definition (Phase 1a) ──

  MAX_THEME_VALIDATION_ATTEMPTS = 3
  THEME_SIMILARITY_THRESHOLD = 0.15  # cosine distance; below this = too similar

  def define_themes(attendees)
    profiles_text = attendees.map { |u| format_profile_compact(u) }.join("\n\n")
    merge_feedback = nil

    MAX_THEME_VALIDATION_ATTEMPTS.times do |attempt|
      prompt = build_theme_prompt(profiles_text, attendees.size,
        group_size: @group_size, custom_instructions: @custom_instructions,
        merge_feedback: merge_feedback)
      log "Phase 1a prompt (attempt #{attempt + 1}): #{prompt.length} chars"

      response = @llm.chat(
        messages: [{ role: :user, content: prompt }],
        system: theme_system_prompt(group_size: @group_size),
        tools: [THEME_TOOL],
        tool_choice: { type: "tool", name: "define_groups" },
        max_tokens: 16384,
        stream: true
      ) { |_chunk| }

      tool_use = response[:tool_use]&.first
      return nil unless tool_use

      input = tool_use[:input]
      groups = input.is_a?(Hash) ? input["groups"] || input[:groups] : nil
      return nil unless groups

      # Validate theme distinctness
      validation = validate_theme_distinctness(groups)
      if validation[:valid]
        log "Theme distinctness validated (attempt #{attempt + 1})"
        return { groups: groups, theme_embeddings: validation[:theme_embeddings] }
      end

      merge_feedback = validation[:feedback]
      log "Themes too similar (attempt #{attempt + 1}): #{merge_feedback}"
    end

    # Last attempt failed validation — use anyway
    log "Theme validation exhausted, using last themes as-is"
    profiles_text = attendees.map { |u| format_profile_compact(u) }.join("\n\n")
    prompt = build_theme_prompt(profiles_text, attendees.size,
      group_size: @group_size, custom_instructions: @custom_instructions)
    response = @llm.chat(
      messages: [{ role: :user, content: prompt }],
      system: theme_system_prompt(group_size: @group_size),
      tools: [THEME_TOOL],
      tool_choice: { type: "tool", name: "define_groups" },
      max_tokens: 16384,
      stream: true
    ) { |_chunk| }
    tool_use = response[:tool_use]&.first
    return nil unless tool_use
    input = tool_use[:input]
    groups = input.is_a?(Hash) ? input["groups"] || input[:groups] : nil
    return nil unless groups

    theme_texts = groups.map { |g| g["description_for_matching"] || g[:description_for_matching] || "" }
    theme_embeddings = EmbeddingService.embed_batch(theme_texts)
    { groups: groups, theme_embeddings: theme_embeddings }
  end

  def validate_theme_distinctness(groups)
    theme_texts = groups.map { |g| g["description_for_matching"] || g[:description_for_matching] || "" }
    theme_embeddings = EmbeddingService.embed_batch(theme_texts)

    if theme_embeddings.nil? || theme_embeddings.size != groups.size
      log "Theme embedding failed — skipping distinctness validation"
      return { valid: true, theme_embeddings: theme_embeddings || [] }
    end

    # Check pairwise cosine distance
    too_close = []
    theme_embeddings.each_with_index do |emb_a, i|
      ((i + 1)...theme_embeddings.size).each do |j|
        dist = cosine_distance(emb_a, theme_embeddings[j])
        if dist < THEME_SIMILARITY_THRESHOLD
          name_a = groups[i]["name"] || groups[i][:name]
          name_b = groups[j]["name"] || groups[j][:name]
          too_close << "\"#{name_a}\" and \"#{name_b}\" (cosine distance: #{dist.round(3)})"
        end
      end
    end

    if too_close.empty?
      { valid: true, theme_embeddings: theme_embeddings }
    else
      { valid: false, feedback: "These group pairs are too similar — merge or differentiate them:\n#{too_close.join("\n")}", theme_embeddings: theme_embeddings }
    end
  end

  # ── Tool schemas ──
  # Prompt builders live in YsmPrompts concern (shared with eval runner)

  THEME_TOOL = {
    name: "define_groups",
    description: "Define group themes for embedding-based attendee matching",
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
              description_for_matching: {
                type: "string",
                description: "2-3 sentences describing the ideal member of this group. Be specific about interests, expertise, geography, and action verbs. Used for embedding-based matching."
              }
            },
            required: %w[name connection_theme description_for_matching]
          }
        }
      },
      required: ["groups"]
    }
  }.freeze

  SUMMARY_TOOL = {
    name: "write_introductions",
    description: "Write taglines, warm introduction summaries, and talking points for a group",
    input_schema: {
      type: "object",
      properties: {
        talking_points: {
          type: "array",
          items: { type: "string" },
          description: "3-5 specific, provocative conversation starters for this group. Reference actual shared interests and name members where relevant."
        },
        member_profiles: {
          type: "array",
          items: {
            type: "object",
            properties: {
              user_id: { type: "integer" },
              name: { type: "string" },
              tagline: { type: "string", description: "Complimentary one-liner, max 100 chars — what you'd brag about this person to the group" },
              summary: { type: "string", description: "1-2 sentence warm introduction (~30 words)" }
            },
            required: %w[user_id name tagline summary]
          }
        }
      },
      required: %w[talking_points member_profiles]
    }
  }.freeze
end
