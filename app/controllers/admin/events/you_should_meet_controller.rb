class Admin::Events::YouShouldMeetController < Admin::BaseController
  before_action :set_event

  def show
    @groups = @event.event_meeting_groups.order(:position)
    @emails = @event.event_meeting_emails.includes(:user, :event_meeting_group)
    @email_counts = {
      total: @emails.count,
      draft: @emails.draft.count,
      approved: @emails.approved.count,
      sent: @emails.sent.count,
      failed: @emails.failed.count
    }
  end

  def generation_status
    clear_stale_ysm_generation!

    render json: {
      status: @event.you_should_meet_status,
      group_count: @event.event_meeting_groups.count,
      message: @event.you_should_meet_progress
    }
  end

  def generate
    @event.update!(
      you_should_meet_status: "generating",
      ysm_group_size: params[:group_size].present? ? params[:group_size].to_i.clamp(3, 20) : @event.ysm_group_size,
      ysm_custom_instructions: params[:custom_instructions]
    )
    YouShouldMeetGenerateJob.perform_later(@event.id)
    redirect_to admin_event_you_should_meet_path(@event), notice: "Generating groups..."
  end

  def approve_email
    find_email.update!(status: "approved")
    redirect_back fallback_location: admin_event_you_should_meet_path(@event)
  end

  def send_email
    email = find_email
    email.mark_sending!
    YouShouldMeetMailJob.perform_later(email.id)
    redirect_back fallback_location: admin_event_you_should_meet_path(@event)
  end

  def approve_all
    @event.event_meeting_emails.draft.update_all(status: "approved")
    redirect_to admin_event_you_should_meet_path(@event), notice: "All emails approved."
  end

  def send_all
    count = @event.event_meeting_emails.approved.count
    YouShouldMeetSendJob.perform_later(@event.id)
    redirect_to admin_event_you_should_meet_path(@event), notice: "Sending #{count} approved emails in background..."
  end

  def retry_failed
    count = @event.event_meeting_emails.failed.update_all(status: "approved")
    redirect_to admin_event_you_should_meet_path(@event), notice: "#{count} failed emails reset to approved."
  end

  def suggest_move
    source_group = @event.event_meeting_groups.find(params[:source_group_id])
    user_id = params[:user_id].to_i
    member = source_group.member_profiles.find { |mp| mp_user_id(mp) == user_id }

    unless member
      render json: { error: "Member not found in group" }, status: :not_found
      return
    end

    other_groups = @event.event_meeting_groups.where.not(id: source_group.id).order(:position)
    if other_groups.empty?
      render json: { suggestions: [] }
      return
    end

    llm = LlmClient.new(adapter: AnthropicAdapter.new(model: AnthropicAdapter::MODEL_HAIKU))
    response = llm.chat(
      messages: [{ role: :user, content: build_suggest_move_prompt(member, source_group, other_groups) }],
      tools: [SUGGEST_MOVE_TOOL],
      tool_choice: { type: "tool", name: "suggest_groups" },
      max_tokens: 2048
    )

    tool_use = response[:tool_use]&.first
    suggestions = tool_use ? (tool_use[:input]["suggestions"] || tool_use[:input][:suggestions] || []) : []

    # Validate group_ids exist in the event
    valid_group_ids = Set.new(other_groups.map(&:id))
    suggestions = suggestions
      .select { |s| valid_group_ids.include?((s["group_id"] || s[:group_id]).to_i) }
      .first(5)

    render json: { suggestions: suggestions }
  rescue => e
    Rails.logger.error("[YouShouldMeet] suggest_move error: #{e.class}: #{e.message}")
    render json: { error: "Failed to generate suggestions. You can still move manually." }, status: :unprocessable_entity
  end

  def move_member
    source_group = @event.event_meeting_groups.find(params[:source_group_id])
    target_group = @event.event_meeting_groups.find(params[:target_group_id])
    user_id = params[:user_id].to_i

    member = source_group.member_profiles.find { |mp| mp_user_id(mp) == user_id }
    unless member
      redirect_back fallback_location: admin_event_you_should_meet_path(@event), alert: "Member not found in source group."
      return
    end

    if source_group.id == target_group.id
      redirect_back fallback_location: admin_event_you_should_meet_path(@event), alert: "Source and target group are the same."
      return
    end

    ActiveRecord::Base.transaction do
      # Remove from source
      new_source_profiles = source_group.member_profiles.reject { |mp| mp_user_id(mp) == user_id }
      source_group.update!(member_profiles: new_source_profiles)

      # Add to target
      new_target_profiles = target_group.member_profiles + [member]
      target_group.update!(member_profiles: new_target_profiles)

      # Move the EventMeetingEmail record
      email = @event.event_meeting_emails.find_by(user_id: user_id, event_meeting_group_id: source_group.id)
      email&.update!(event_meeting_group_id: target_group.id)
    end

    # Regenerate talking points for both affected groups (fire-and-forget)
    begin
      [source_group, target_group].each do |g|
        g.reload
        next if g.member_profiles.size <= 1
        new_points = generate_talking_points_for_group(g)
        g.update!(talking_points: new_points) if new_points
      end
    rescue => e
      Rails.logger.error("[YouShouldMeet] talking points regeneration failed: #{e.class}: #{e.message}")
    end

    member_name = member["name"] || member[:name]
    redirect_back fallback_location: admin_event_you_should_meet_path(@event),
      notice: "Moved #{member_name} to #{target_group.name}."
  end

  def regenerate_talking_points
    group = @event.event_meeting_groups.find(params[:group_id])

    if group.member_profiles.size <= 1
      redirect_back fallback_location: admin_event_you_should_meet_path(@event),
        notice: "Group has too few members to generate talking points."
      return
    end

    new_points = generate_talking_points_for_group(group)
    if new_points
      group.update!(talking_points: new_points)
      redirect_back fallback_location: admin_event_you_should_meet_path(@event),
        notice: "Talking points updated for #{group.name}."
    else
      redirect_back fallback_location: admin_event_you_should_meet_path(@event),
        alert: "Failed to generate talking points. Please try again."
    end
  end

  def update_meeting_area
    group = @event.event_meeting_groups.find(params[:group_id])
    group.update!(meeting_area: params[:meeting_area].to_i.clamp(0, 30))
    redirect_back fallback_location: admin_event_you_should_meet_path(@event)
  end

  def group_show
    @group = @event.event_meeting_groups.find(params[:id])
    @groups = @event.event_meeting_groups.order(:position)
    user_ids = @group.member_profiles.map { |mp| mp_user_id(mp) }
    @users_by_id = User.where(id: user_ids).index_by(&:id)
  end

  def group_print
    @group = @event.event_meeting_groups.find(params[:id])
    render layout: "minimal"
  end

  private

  STALE_YSM_TIMEOUT = 15.minutes

  def clear_stale_ysm_generation!
    return unless @event.you_should_meet_status.in?(%w[generating validating])
    return unless @event.updated_at < STALE_YSM_TIMEOUT.ago

    Rails.logger.warn "[StaleJobSweeper] Clearing stale YSM generation for Event##{@event.id} " \
                      "(started #{@event.updated_at.iso8601}, threshold #{STALE_YSM_TIMEOUT.inspect})"

    rows = Event.where(id: @event.id, you_should_meet_status: %w[generating validating])
                .update_all(
                  you_should_meet_status: "failed",
                  you_should_meet_progress: "Generation timed out — please retry."
                )
    @event.reload if rows > 0
  rescue => e
    Rails.logger.error "[StaleJobSweeper] Failed to clear stale YSM generation for Event##{@event.id}: #{e.class}: #{e.message}"
  end

  def set_event
    @event = Event.find(params[:event_id])
  end

  def mp_user_id(mp)
    (mp["user_id"] || mp[:user_id]).to_i
  end

  def find_email
    @event.event_meeting_emails.find(params[:email_id])
  end

  def generate_talking_points_for_group(group)
    members_text = group.member_profiles.map do |mp|
      name = mp["name"] || mp[:name]
      summary = mp["summary"] || mp[:summary]
      "- #{name}: #{summary}"
    end.join("\n")

    llm = LlmClient.new(adapter: AnthropicAdapter.new(model: AnthropicAdapter::MODEL_HAIKU))
    response = llm.chat(
      messages: [{ role: :user, content: build_talking_points_prompt(group, members_text) }],
      tools: [TALKING_POINTS_TOOL],
      tool_choice: { type: "tool", name: "generate_talking_points" },
      max_tokens: 2048
    )

    tool_use = response[:tool_use]&.first
    return nil unless tool_use
    tool_use[:input]["talking_points"] || tool_use[:input][:talking_points]
  rescue => e
    Rails.logger.error("[YouShouldMeet] generate_talking_points error: #{e.class}: #{e.message}")
    nil
  end

  def build_talking_points_prompt(group, members_text)
    <<~PROMPT
      Generate conversation topics for a group of people meeting at a civic engagement event.
      These will be printed on table cards to help spark meaningful discussion.

      GROUP: "#{group.name}"
      THEME: #{group.connection_theme}

      MEMBERS:
      #{members_text}

      Rules:
      1. COVERAGE: Every member must appear in at least one talking point.
      2. SHARED TOPICS FIRST: Strongly prefer topics that 2 or more members can discuss
         from personal experience. These create the best discussions — people bonding over
         shared knowledge and different angles on the same problem.
      3. SOLO TOPICS ONLY IF REMARKABLE: Only give someone their own talking point if their
         experience is truly exceptional — climbing Everest, building something unprecedented,
         achieving something society thought impossible, or deep rare expertise that nobody
         else at the table has. Ordinary professional experience should be woven into shared topics.
      4. RANK ORDER by likelihood of:
         - Creating genuine bonds and camaraderie between members
         - Leading to actual political collaboration or joint action
         - Sparking an energetic, substantive conversation (not polite small talk)
      5. FORMAT: Name the relevant members and frame a specific question or discussion prompt.
    PROMPT
  end

  def build_suggest_move_prompt(member, source_group, other_groups)
    member_name = member["name"] || member[:name]
    member_summary = member["summary"] || member[:summary]

    groups_text = other_groups.map do |g|
      members_list = g.member_profiles.map { |mp| mp["name"] || mp[:name] }.join(", ")
      "Group ID:#{g.id} \"#{g.name}\" — Theme: #{g.connection_theme} — Members: #{members_list}"
    end.join("\n")

    <<~PROMPT
      A member needs to be moved from their current group. Suggest up to 5 groups (from best fit to worst)
      where this person would have the most interesting conversations.

      MEMBER TO MOVE:
      Name: #{member_name}
      Summary: #{member_summary}
      Current group: "#{source_group.name}" (#{source_group.connection_theme})

      AVAILABLE GROUPS:
      #{groups_text}

      For each suggestion, explain specifically why this person would connect with the members of that group.
      Rank from best fit to worst. Only suggest groups where there's a genuine connection.
    PROMPT
  end

  TALKING_POINTS_TOOL = {
    name: "generate_talking_points",
    description: "Generate ranked conversation topics for a group, mentioning members by name",
    input_schema: {
      type: "object",
      properties: {
        talking_points: {
          type: "array",
          items: { type: "string" },
          description: "Ordered talking points, best first. Each names specific members."
        }
      },
      required: ["talking_points"]
    }
  }.freeze

  SUGGEST_MOVE_TOOL = {
    name: "suggest_groups",
    description: "Suggest the best groups for a member to be moved to",
    input_schema: {
      type: "object",
      properties: {
        suggestions: {
          type: "array",
          items: {
            type: "object",
            properties: {
              group_id: { type: "integer", description: "ID of the suggested group" },
              group_name: { type: "string", description: "Name of the group" },
              reason: { type: "string", description: "1-2 sentence explanation of why this person would fit" }
            },
            required: %w[group_id group_name reason]
          }
        }
      },
      required: ["suggestions"]
    }
  }.freeze
end
