class Admin::UsersController < Admin::BaseController
  skip_before_action :require_admin_access, only: [:stop_impersonating]
  skip_before_action :enforce_permits, only: [:stop_impersonating]

  FILTER_LABELS = {
    nil => "All", "active" => "Active", "approved" => "Approved",
    "applied" => "Applied", "no_application" => "No App",
    "blocked" => "Blocked", "admins" => "Admins", "lifetime" => "Lifetime",
    "elected" => "Elected", "press" => "Press"
  }.freeze

  CSV_HEADERS = [
    "Name", "Email", "Membership Status", "Membership Type",
    "Applied At", "Approved At", "Activated At", "Expires At",
    "Affinity Score", "Recommendation", "Affinity Reasoning", "Flags", "Block List Matches",
    "X Handle", "LinkedIn URL",
    "Location", "City", "State", "Supervisor District",
    "Why Join", "Grew Up", "Civic Anger Story", "Most Broken", "Influential Leader",
    "Email Verified", "Blocked", "Admin", "Joined",
    "Elected Official", "Elected Office", "Elected Jurisdiction",
    "Member of Press", "Press Outlet", "Press Role"
  ].freeze

  def index
    @pagy, @users = pagy(filtered_users.includes(:membership), limit: 20)

    # Preload bounced emails for badge display
    emails = @users.map(&:email_address)
    @bounced_emails = EmailEvent.currently_bounced_emails(emails)
  end

  def export
    require "csv"

    users = filtered_users.includes(:membership, :applicant_screening, :social_connections)

    csv = CSV.generate(headers: true) do |row|
      row << CSV_HEADERS

      users.find_each do |user|
        m = user.membership
        s = user.applicant_screening
        linkedin = user.social_connections.find { |sc| sc.provider == "linkedin" && sc.active? }

        flags = s&.flags&.map { |f| "#{f['severity']}: #{f['category']} - #{f['detail']}" }&.join(" ; ")
        block_matches = s&.block_list_matches&.map { |b| b["username"] }&.compact&.join(", ")

        row << [
          user.name,
          user.email_address,
          m&.status,
          m&.membership_type,
          m&.applied_at&.strftime("%Y-%m-%d"),
          m&.approved_at&.strftime("%Y-%m-%d"),
          m&.activated_at&.strftime("%Y-%m-%d"),
          m&.expires_at&.strftime("%Y-%m-%d"),
          s&.affinity_score,
          s&.recommendation,
          s&.affinity_reasoning,
          flags,
          block_matches,
          user.x_handle,
          linkedin&.profile_url,
          m&.location,
          user.city,
          user.state,
          user.supervisor_district,
          m&.why_join,
          m&.grew_up,
          m&.civic_anger_story,
          m&.most_broken,
          m&.influential_leader,
          user.email_verified_at.present? ? "Yes" : "No",
          user.blocked_at.present? ? "Yes" : "No",
          user.admin? ? "Yes" : "No",
          user.created_at.strftime("%Y-%m-%d"),
          user.elected_official? ? "Yes" : "No",
          user.elected_official_office,
          user.elected_official_jurisdiction,
          user.member_of_press? ? "Yes" : "No",
          user.press_outlet,
          user.press_role
        ]
      end
    end

    filter_label = FILTER_LABELS[params[:status]] || "All"
    filename = "Garry's List Users - #{filter_label} - #{Date.current.iso8601}.csv"
    send_data csv, filename: filename, type: "text/csv"
  end

  def search
    query = params[:q].to_s.strip
    return render json: { results: [] } if query.length < 2

    users = User.includes(:membership)
      .where("name ILIKE :q OR email_address ILIKE :q", q: "%#{ActiveRecord::Base.sanitize_sql_like(query)}%")
      .order(created_at: :desc)

    case params[:status]
    when "elected" then users = users.where(elected_official: true)
    when "press" then users = users.where(member_of_press: true)
    end

    users = users.limit(8)

    render json: {
      results: users.map { |u|
        result = {
          id: u.id,
          name: u.name || "No name",
          email: u.email_address,
          membership_status: u.membership&.status,
          url: admin_user_path(u)
        }
        if u.elected_official?
          result[:elected_official] = true
          result[:elected_official_office] = u.elected_official_office
          result[:elected_official_jurisdiction] = u.elected_official_jurisdiction
        end
        if u.member_of_press?
          result[:member_of_press] = true
          result[:press_outlet] = u.press_outlet
          result[:press_role] = u.press_role
        end
        result
      }
    }
  end

  def show
    @user = User.find(params[:id])
    @recent_comments = @user.comments.includes(:post).order(created_at: :desc).limit(10)

    # Comments tab (conditionally loaded)
    if params[:tab] == "comments"
      @pagy_comments, @user_comments = pagy(@user.comments.includes(:post).order(created_at: :desc), limit: 25)
    end
    @user_comments_count = @user.comments.count

    # Load chat conversations
    @conversations = @user.chat_conversations.includes(:chat_messages).order(updated_at: :desc)
    @total_messages = @user.chat_conversations.joins(:chat_messages).count

    # Load political profile and memories
    @political_profile = @user.political_profile
    @memories = @user.memories.order(created_at: :desc)

    # Article views (for Activity tab)
    @article_views = @user.article_views.includes(:post).order(visited_at: :desc).limit(50)

    # Email activity
    @email_stats = EmailEvent.stats_for(@user.email_address)
    @email_log = EmailEvent.email_log_for(@user)

    # Email conversations tab data
    @digest_emails_with_replies = @user.user_emails
      .where(status: "sent")
      .includes(:user_replies)
      .order(sent_at: :desc)
      .limit(20)
    @unread_reply_count = @user.user_replies.unread.count

    # Audit log tab data
    @audit_events_on_user = AdminAuditEvent
      .where(target_user_id: @user.id)
      .includes(:admin_user).order(created_at: :desc).limit(20)
    @audit_events_by_user = AdminAuditEvent
      .where(admin_user_id: @user.id)
      .includes(:target_user).order(created_at: :desc).limit(20)

    # Login history tab data (conditionally loaded)
    if params[:tab] == "logins"
      @pagy_logins, @user_logins = pagy(
        @user.login_events.order(created_at: :desc),
        limit: 25, page_param: :logins_page
      )
    end
    @login_events_count = @user.login_events.count

    # Devices tab data (conditionally loaded)
    @device_sightings_count = @user.device_sightings.count
    if params[:tab] == "devices"
      @device_sightings = @user.device_sightings
        .includes(device_fingerprint: { device_sightings: :user })
        .order(created_at: :desc)
    end

    # Membership application tab data
    @membership = Membership.includes(:approved_by).find_by(user_id: @user.id)
    if @membership
      @screening = @user.applicant_screening
      @social_connections = @user.social_connections.order(:provider, :created_at)
      @block_list_matches = BlockListMatcher.check_user(@user)
    end
  end

  def block
    @user = User.find(params[:id])
    if @user.admin?
      redirect_to admin_user_path(@user), alert: "Cannot block admin users."
      return
    end

    result = UserBlockCascade.new(@user, blocked_by: current_user).block
    bust_nav_cache

    parts = ["#{@user.name || @user.email_address} has been blocked"]
    parts << "#{result[:device_count]} device(s) blocked" if result[:device_count] > 0
    parts << "#{result[:ip_count]} IP(s) blocked" if result[:ip_count] > 0
    redirect_to admin_user_path(@user), notice: parts.join(". ") + "."
  end

  def unblock
    @user = User.find(params[:id])
    UserBlockCascade.new(@user, blocked_by: current_user).unblock
    bust_nav_cache
    redirect_to admin_user_path(@user), notice: "#{@user.name || @user.email_address} has been unblocked."
  end

  def toggle_comment_approval
    @user = User.find(params[:id])
    new_value = !@user.comments_require_approval
    @user.update!(comments_require_approval: new_value)
    action = new_value ? "enable_comment_approval" : "disable_comment_approval"
    AdminAuditEvent.log!(action: action, target: @user)
    notice = new_value ?
      "#{@user.display_name}'s comments now require approval." :
      "#{@user.display_name}'s comments no longer require approval."
    redirect_to admin_user_path(@user), notice: notice
  end

  def clear_bounce
    @user = User.find(params[:id])
    EmailEvent.clear_bounce!(@user.email_address, cleared_by: current_user.email_address)
    redirect_to admin_user_path(@user), notice: "Bounce cleared for #{@user.email_address}"
  end

  def mark_replies_read
    @user = User.find(params[:id])
    count = @user.digest_replies.unread.update_all(admin_read_at: Time.current)
    redirect_to admin_user_path(@user, tab: "emails"), notice: "Marked #{count} #{"reply".pluralize(count)} as read"
  end

  def toggle_reply_read
    @user = User.find(params[:id])
    reply = @user.digest_replies.find(params[:reply_id])
    if reply.admin_read_at.present?
      reply.update!(admin_read_at: nil)
    else
      reply.update!(admin_read_at: Time.current)
    end
    redirect_to admin_user_path(@user, tab: "emails")
  end


  def summary
    @user = User.find(params[:id])
    @conversations = @user.chat_conversations.includes(:chat_messages).order(updated_at: :desc)
    @total_messages = @user.chat_conversations.joins(:chat_messages).count
    @political_profile = @user.political_profile
    @memories = @user.memories.order(created_at: :desc)
    @user_summary = generate_user_summary

    render partial: "summary", locals: { user: @user, summary: @user_summary }
  end

  def merge
    @user = User.find(params[:id])
    if @user.admin?
      redirect_to admin_user_path(@user), alert: "Cannot merge admin users. Remove admin status first."
      return
    end
    redirect_to(admin_user_path(@user), alert: "This user has already been merged.") if @user.merged?
  end

  def merge_preview
    @user = User.find(params[:id])
    @target = User.find(params[:target_id])
    service = AccountMergeService.new(source_user: @user, target_user: @target, performed_by: current_user)
    @preview = service.preview
    render partial: "merge_preview",
           locals: {
             preview: @preview,
             source: @user,
             target: @target,
             event_conflicts: shared_event_invitation_conflicts(@user, @target)
           }
  rescue AccountMergeService::Error => e
    render partial: "merge_preview_error", locals: { error: e.message }
  end

  def merge_execute
    @user = User.find(params[:id])
    @target = User.find(params[:target_id])
    keep_membership = params[:keep_membership]&.to_sym
    keep_membership = nil unless keep_membership.in?([:source, :target])

    # Refuse when both sides hold a non-declined invitation for the same
    # event. AccountMergeService's DEDUP_TRANSFER would silently drop the
    # source's invitation via unique_on: [:event_id], which causes seat
    # loss — 2 people paid, 1 seat remains on the event. Safer to block
    # the merge and force the admin to reconcile seats manually.
    conflicts = shared_event_invitation_conflicts(@user, @target)
    if conflicts.any?
      event_names = conflicts.map { |e| e.name }.join(", ")
      redirect_to merge_admin_user_path(@user, return_to: params[:return_to]),
                  alert: "Cannot merge: both users have invitations for #{event_names}. " \
                         "Would silently drop one side's seats. Reconcile on the event admin page first."
      return
    end

    service = AccountMergeService.new(source_user: @user, target_user: @target, performed_by: current_user)
    service.execute!(keep_membership: keep_membership)

    redirect_to safe_return_path_or(admin_user_path(@target)),
                notice: "Successfully merged #{@user.email_address} into #{@target.email_address}."
  rescue AccountMergeService::Error => e
    redirect_to merge_admin_user_path(@user, return_to: params[:return_to]),
                alert: "Merge failed: #{e.message}"
  end

  def edit
    @user = User.find(params[:id])
  end

  def update
    @user = User.find(params[:id])

    # Handle admin flag separately to avoid mass assignment vulnerability
    @user.assign_attributes(user_params)
    @user.admin = params[:user][:admin] == "1" if params[:user].key?(:admin)

    # Handle comments_require_approval separately (like admin flag)
    if params[:user].key?(:comments_require_approval)
      @user.comments_require_approval = params[:user][:comments_require_approval] == "1"
    end

    approval_changed = @user.comments_require_approval_changed?

    if @user.save
      if approval_changed
        action = @user.comments_require_approval ? "enable_comment_approval" : "disable_comment_approval"
        AdminAuditEvent.log!(action: action, target: @user)
      end
      redirect_to admin_user_path(@user), notice: "User updated successfully."
    else
      render :edit, status: :unprocessable_entity
    end
  end

  def impersonate
    @user = User.find(params[:id])

    if @user.admin?
      redirect_to admin_user_path(@user), alert: "Cannot impersonate admin users."
      return
    end

    Current.session.update!(impersonating_user_id: @user.id)
    AdminAuditEvent.log!(action: "impersonate_user", target: @user)
    redirect_to root_path, notice: "Now impersonating #{@user.name || @user.email_address}"
  end

  def stop_impersonating
    unless Current.session&.impersonating_user_id.present?
      redirect_to root_path
      return
    end

    impersonated_user = User.find_by(id: Current.session.impersonating_user_id)
    Current.session.update!(impersonating_user_id: nil)
    AdminAuditEvent.log!(action: "stop_impersonating", target: impersonated_user)
    redirect_to admin_users_path, notice: "Stopped impersonating."
  end

  private

  # Whitelisted return_to used after merge_execute. Only accepts internal
  # same-origin paths — never external URLs, never arbitrary strings. This
  # lets the event admin review flow hand off to /admin/users/:id/merge
  # and land back on the event page without exposing an open-redirect.
  def safe_return_path_or(default)
    return_to = params[:return_to].to_s
    return default if return_to.blank?
    # Must start with / and not // (protocol-relative URL) and not contain
    # a scheme. Rails recognizes a valid internal path.
    return default unless return_to.start_with?("/")
    return default if return_to.start_with?("//")
    return default if return_to.include?(":")
    return_to
  end

  # Returns Events where BOTH users have a non-declined EventInvitation.
  # Used to block a merge that would silently drop one side's seats via
  # AccountMergeService's DEDUP_TRANSFER (unique_on: [:event_id]).
  def shared_event_invitation_conflicts(source, target)
    source_event_ids = source.event_invitations.where.not(status: "declined").pluck(:event_id)
    return Event.none if source_event_ids.empty?
    target_event_ids = target.event_invitations.where.not(status: "declined").pluck(:event_id)
    shared = source_event_ids & target_event_ids
    return Event.none if shared.empty?
    Event.where(id: shared)
  end

  def user_params
    # Note: :admin is handled separately in #update to avoid mass assignment vulnerability
    params.require(:user).permit(:name, :force_password_reset,
      :elected_official, :elected_official_office, :elected_official_jurisdiction,
      :member_of_press, :press_outlet, :press_role)
  end

  def filtered_users
    users = User.order(created_at: :desc)

    if params[:status].present?
      case params[:status]
      when "active"
        users = users.joins(:membership).where(memberships: { status: "active" })
      when "applied"
        users = users.joins(:membership).where(memberships: { status: "applied" })
      when "no_membership", "no_application"
        users = users.left_joins(:membership).where(memberships: { id: nil })
      when "approved"
        users = users.joins(:membership).where(memberships: { status: "approved" })
      when "blocked"
        users = users.where.not(blocked_at: nil)
      when "admins"
        users = users.where(admin: true)
      when "lifetime"
        users = users.joins(:membership).where(memberships: { membership_type: "lifetime" })
      when "elected"
        users = users.where(elected_official: true)
      when "press"
        users = users.where(member_of_press: true)
      end
    end

    # IP filter — find all users from this IP neighborhood
    # IPv6: /48 prefix match (same ISP customer = same household)
    # IPv4: exact match
    if params[:ip].present?
      users = users.where(id: User.sharing_ip_neighborhood(params[:ip]))
    end

    # Location filters
    users = users.where(city: params[:city]) if params[:city].present?
    users = users.where(county: params[:county]) if params[:county].present?
    users = users.where(state: params[:state]) if params[:state].present?
    users = users.where(country: params[:country]) if params[:country].present?
    users = users.where(supervisor_district: params[:district]) if params[:district].present?

    users
  end

  def generate_user_summary
    email_stats = EmailEvent.stats_for(@user.email_address)
    return nil if @conversations.empty? && @memories.empty? && @political_profile.blank? && email_stats.values.sum == 0

    # Build context for the summary
    context_parts = []

    # Basic info
    context_parts << "User: #{@user.name || 'No name'} (#{@user.email_address})"
    context_parts << "District: #{@user.supervisor_district || 'Unknown'}"
    context_parts << "Member: #{@user.membership&.status || 'none'}"
    context_parts << "Joined: #{@user.created_at.strftime('%B %Y')}"

    # Political profile
    if @political_profile.present?
      context_parts << "\n## Political Profile (Completeness: #{@political_profile.completeness_score}%)"
      context_parts << "Origin story: #{@political_profile.political_origin_story}" if @political_profile.political_origin_story.present?
      context_parts << "Goals: #{@political_profile.political_goals}" if @political_profile.political_goals.present?
      context_parts << "Motivation: #{@political_profile.garrys_list_motivation}" if @political_profile.garrys_list_motivation.present?

      if @political_profile.issue_positions.present? && @political_profile.issue_positions.any?
        positions = @political_profile.issue_positions.map { |p| "#{p['issue']}: #{p['stance']}" }.join(", ")
        context_parts << "Issue positions: #{positions}"
      end

      if @political_profile.admired_politicians.present? && @political_profile.admired_politicians.any?
        admired = @political_profile.admired_politicians.map { |p| "#{p['name']} (#{p['reasons']})" }.join("; ")
        context_parts << "Admires: #{admired}"
      end

      if @political_profile.disliked_politicians.present? && @political_profile.disliked_politicians.any?
        disliked = @political_profile.disliked_politicians.map { |p| "#{p['name']} (#{p['reasons']})" }.join("; ")
        context_parts << "Dislikes: #{disliked}"
      end
    end

    # Memories
    if @memories.any?
      context_parts << "\n## Memories (#{@memories.count} total)"
      @memories.limit(20).each do |m|
        context_parts << "- [#{m.memory_type}/#{m.category}] #{m.content} (confidence: #{m.confidence}%)"
      end
    end

    # Reading behavior
    article_views = @user.article_views.engaged.includes(post: :channels).order(visited_at: :desc).limit(20)
    if article_views.any?
      total_engaged = @user.article_views.engaged.count
      context_parts << "\n## Reading Behavior (#{total_engaged} engaged reads, 30s+ each)"

      channel_reads = article_views.flat_map { |v| v.post.channels.map { |c| [c.display_name, v.duration_seconds] } }
        .group_by(&:first)
        .transform_values { |pairs| pairs.sum(&:last) }
        .sort_by { |_, secs| -secs }

      if channel_reads.any?
        context_parts << "Top topics by reading time: #{channel_reads.first(5).map { |name, secs| "#{name} (#{secs / 60}m)" }.join(", ")}"
      end
      context_parts << "Recent reads: #{article_views.first(5).map { |v| "#{v.post.title} (#{v.duration_seconds}s)" }.join(", ")}"
    end

    # Chat summary
    if @conversations.any?
      context_parts << "\n## Chat Activity"
      context_parts << "Total conversations: #{@conversations.count}"
      context_parts << "Total messages: #{@total_messages}"

      # Include recent conversation snippets
      context_parts << "\nRecent conversations:"
      @conversations.limit(5).each do |conv|
        messages = conv.chat_messages.by_created.limit(6)
        context_parts << "\n### #{conv.title || 'Untitled'} (#{conv.created_at.strftime('%b %d')})"
        messages.each do |msg|
          role = msg.role == "user" ? "User" : "Agent"
          context_parts << "#{role}: #{msg.content.truncate(200)}"
        end
      end
    end

    # Email engagement
    if email_stats.values.sum > 0
      context_parts << "\n## Email Engagement"
      context_parts << "Emails sent: #{email_stats[:sent]}, delivered: #{email_stats[:delivered]}"
      context_parts << "Opens: #{email_stats[:opened]}, clicks: #{email_stats[:clicked]}"
      context_parts << "Bounces: #{email_stats[:bounced]}, complaints: #{email_stats[:complained]}"

      recent_clicks = @user.email_events.where(event_type: "clicked").order(created_at: :desc).limit(10)
      if recent_clicks.any?
        context_parts << "Recent link clicks:"
        recent_clicks.each do |click|
          context_parts << "- #{click.clicked_url} (#{click.created_at.strftime('%d %b')})"
        end
      end

      context_parts << "WARNING: Email bounced - address may be invalid" if email_stats[:bounced] > 0
      context_parts << "WARNING: User marked email as spam" if email_stats[:complained] > 0
    end

    # Signup forensics
    if @user.signup_metadata.present? && @user.signup_metadata.any?
      context_parts << "\n## Signup Source"
      context_parts << "Signup method: #{@user.signup_metadata['signup_source']}"
      context_parts << "Referrer: #{@user.signup_metadata['referrer']}" if @user.signup_metadata["referrer"].present?
    end

    # Generate summary using Claude
    llm = LlmClient.new(adapter: AnthropicAdapter.new(model: AnthropicAdapter::MODEL_SONNET))
    response = llm.chat(
      messages: [{ role: :user, content: "Summarize this user for an admin:\n\n#{context_parts.join("\n")}" }],
      system: "You are an admin assistant summarizing user data for Garry's List, a political engagement platform. Provide a concise, insightful summary of this user - who they are politically, what they care about, their engagement level (including email open/click behavior), and any notable patterns or red flags. Be direct and useful for an admin trying to understand this user quickly. Do NOT include any title or header like 'User Summary:' - just start directly with the content.",
      max_tokens: 500
    )

    response[:content]
  rescue => e
    Rails.logger.error("Failed to generate user summary: #{e.message}")
    nil
  end
end
