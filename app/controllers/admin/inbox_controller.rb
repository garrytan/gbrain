class Admin::InboxController < Admin::BaseController
  include InboxConversationQuery

  after_action :bust_nav_cache, only: %i[skip_reply unskip_reply send_queued retry_failed generate_response
                                         create_reminder skip_article_idea unskip_article_idea generate_from_idea]

  def index
    @filter = params[:filter] || "needs_review"

    respond_to do |format|
      format.html
      format.json do
        # Conversation items
        conv_ids = filtered_conversation_ids(@filter)
        if params[:q].present?
          conv_ids = search_conversation_ids(conv_ids, params[:q])
        end
        conv_items = build_conversation_summaries(conv_ids)

        # Article idea items
        idea_items = build_article_idea_summaries(@filter, params[:q])

        # Merge and sort unified list
        items = (conv_items + idea_items).sort_by { |i| i[:latest_at] || "" }.reverse

        # Counts (across all items)
        counts = compute_unified_counts

        # Paginate the merged list
        per_page = 25
        page = (params[:page] || 1).to_i
        total_pages = [(items.length.to_f / per_page).ceil, 1].max
        paginated = items.slice((page - 1) * per_page, per_page) || []

        render json: {
          items: paginated,
          counts: counts,
          page: page,
          pages: total_pages,
          has_more: page < total_pages
        }
      end
    end
  end

  # GET /admin/inbox/conversation?id=123
  def conversation
    conv_id = params[:id].to_i
    conversations = build_conversations([conv_id])

    conv = conversations.first
    if conv && conv[:messages].any?
      conv[:status] = derive_server_status(conv)
      render json: conv
    else
      render json: { error: "Not found" }, status: :not_found
    end
  end

  # GET /admin/inbox/article_idea_detail?id=123
  def article_idea_detail
    idea = ArticleIdea.includes(:user, :post).find(params[:id])
    idea.update!(admin_read_at: Time.current) if idea.admin_read_at.nil?

    user = idea.user
    screening = user.applicant_screening
    user_data = build_user_data(user, screening, nil)

    # Add past ideas count
    user_data[:past_ideas_count] = user.article_ideas.where.not(id: idea.id).count

    render json: {
      id: idea.id,
      body: idea.body,
      status: idea.status,
      enrichment_data: idea.enrichment_data,
      post_id: idea.post_id,
      post_title: idea.post&.title,
      created_at: idea.created_at.iso8601,
      user: user_data
    }
  end

  def show
    @user = User.find(params[:id])
    @emails = @user.user_emails.order(created_at: :desc).limit(20)
    @replies = @user.user_replies.order(created_at: :desc).limit(20)
    @thread = (@emails + @replies).sort_by(&:created_at)
  end

  # Batch-send all approved responses
  INBOX_SEND_LOCK_KEY = Zlib.crc32("inbox_send_queued")

  def send_queued
    locked = ActiveRecord::Base.connection.select_value(
      "SELECT pg_try_advisory_lock(#{INBOX_SEND_LOCK_KEY})"
    )
    unless locked
      return render json: { error: "Send already in progress" }, status: :conflict
    end

    begin
      approved_responses = UserEmail.where(email_type: "response", status: "approved")

      results = ResendBatchSender.new.send_batch!(approved_responses,
        mailer_method: ->(email) { UserMailer.response(email) },
        on_sent: ->(email) {
          email.in_response_to_reply&.update!(inbox_status: "responded")
        }
      )

      render json: results
    ensure
      ActiveRecord::Base.connection.execute(
        "SELECT pg_advisory_unlock(#{INBOX_SEND_LOCK_KEY})"
      )
    end
  end

  # Retry all failed responses
  def retry_failed
    failed = UserEmail.where(email_type: "response", status: "failed")
    results = ResendBatchSender.retry_failed!(failed,
      mailer_method: ->(email) { UserMailer.response(email) },
      on_sent: ->(email) {
        email.in_response_to_reply&.update!(inbox_status: "responded")
      }
    )
    render json: results
  end

  # Skip a reply directly (for conversations with no response draft)
  def skip_reply
    reply = UserReply.find(params[:reply_id])
    reply.update!(inbox_status: "skipped", admin_read_at: Time.current)
    render json: { status: "skipped" }
  end

  # Unskip a reply directly (for conversations with no response draft)
  def unskip_reply
    reply = UserReply.find(params[:reply_id])
    reply.update!(inbox_status: "needs_review")
    render json: { status: "unskipped" }
  end

  # Trigger AI response generation for a reply that has no draft
  def generate_response
    reply = UserReply.find(params[:reply_id])

    if reply.response_email.present?
      render json: { status: "already_exists", response_id: reply.response_email.id }, status: :unprocessable_entity
      return
    end

    if reply.inbox_status == "generating"
      render json: { status: "already_generating" }
      return
    end

    reply.update!(inbox_status: "generating")

    if reply.processing_status == "pending"
      ProcessUserReplyJob.perform_later(reply.id)
    else
      GenerateResponseJob.perform_later(reply.id)
    end

    render json: { status: "generating" }
  end

  # Create an AI-generated reminder for a sent conversation (follow-up nudge)
  def create_reminder
    source_email = UserEmail.find(params[:response_email_id])

    unless source_email.status == "sent"
      render json: { error: "Can only create reminders for sent emails" }, status: :unprocessable_entity
      return
    end

    # Guard: one active reminder draft per sent email
    existing = UserEmail.reminders
      .where(reminder_for_email_id: source_email.id)
      .where.not(status: %w[sent bounced])
      .first
    if existing.present?
      render json: { status: "already_exists", reminder_id: existing.id }, status: :unprocessable_entity
      return
    end

    # Pre-populate recipient defaults from source email + reply CCs
    reply = source_email.in_response_to_reply
    default_to = source_email.final_to.presence || [source_email.user&.email_address].compact
    default_cc = ((source_email.final_cc || []) | (reply&.other_recipients || [])).compact.uniq

    reminder = UserEmail.create!(
      email_type: "reminder",
      status: "generating",
      reminder_for_email_id: source_email.id,
      conversation_id: source_email.conversation_id,
      user: source_email.user,
      edited_by: current_user,
      final_to: default_to,
      final_cc: default_cc
    )

    GenerateReminderJob.perform_later(reminder.id)

    render json: {
      status: "generating",
      reminder_id: reminder.id,
      default_to: default_to,
      default_cc: default_cc
    }
  rescue ActiveRecord::RecordNotUnique
    existing = UserEmail.reminders
      .where(reminder_for_email_id: source_email.id)
      .where.not(status: %w[sent bounced])
      .first!
    render json: { status: "already_exists", reminder_id: existing.id }, status: :unprocessable_entity
  end

  # ─── Article Idea Actions ───

  def skip_article_idea
    idea = ArticleIdea.find(params[:id])
    return render json: { error: "Not found" }, status: :not_found if idea.user.blocked?

    idea.update!(status: "skipped", admin_read_at: Time.current)
    render json: { status: "skipped" }
  end

  def unskip_article_idea
    idea = ArticleIdea.find(params[:id])
    return render json: { error: "Not found" }, status: :not_found if idea.user.blocked?

    idea.update!(status: "enriching")
    ArticleIdeaEnrichmentJob.perform_later(idea.id)
    render json: { status: "unskipped" }
  end

  def generate_from_idea
    idea = ArticleIdea.find(params[:id])
    return render json: { error: "Not found" }, status: :not_found if idea.user.blocked?

    # Guard against double-generate
    if idea.generating? || idea.generated?
      render json: { status: "already_generating", post_id: idea.post_id }
      return
    end

    tier = params[:tier] || "quick"
    urls_text = params[:selected_urls].present? ? "\n\n#{Array(params[:selected_urls]).join("\n")}" : ""
    prompt = idea.body + urls_text

    post = PostCreationService.new(
      prompt: prompt,
      author: current_user,
      article_idea: idea,
      tier: tier
    ).create!

    render json: { status: "generating", post_id: post.id }
  end

  def rewrites
    @rewrites = UserEmail.where(email_type: "response")
      .where.not(final_body: nil)
      .includes(:user, :in_response_to_reply)
      .order(updated_at: :desc)
      .limit(50)
  end

  # Pure function — no instance state. Class method so BaseController can reuse it
  # for the nav badge count without instantiating an InboxController.
  def self.derive_display_status(inbox_status, draft_status)
    case inbox_status
    when "skipped" then "skipped"
    when "approved" then "approved"
    when "responded" then "sent"
    when "generating" then "generating"
    else
      case draft_status
      when "generating" then "generating"
      when "approved" then "approved"
      when "sending" then "sending"
      when "sent" then "sent"
      when "failed" then "failed"
      when nil then "pending"
      else "generated"
      end
    end
  end

  # Count conversations + article ideas needing review (for nav badge, cached 5min).
  # Excludes blocked users' conversations and article ideas.
  def self.needs_review_count
    # Blocked user conversation IDs to exclude
    blocked_conv_ids = UserReply.joins(:user)
      .where.not(users: { blocked_at: nil })
      .where.not(conversation_id: nil)
      .distinct.pluck(:conversation_id)

    # Conversations needing review
    latest_replies = UserReply.select(
      "DISTINCT ON (conversation_id) conversation_id, inbox_status"
    ).where.not(conversation_id: nil)
     .order(Arel.sql("conversation_id, COALESCE(received_at, created_at) DESC"))

    latest_drafts = UserEmail.select(
      "DISTINCT ON (conversation_id) conversation_id, status"
    ).where(email_type: "response")
     .where.not(conversation_id: nil)
     .order(Arel.sql("conversation_id, created_at DESC"))

    draft_map = latest_drafts.index_by(&:conversation_id)

    conv_count = latest_replies.count do |r|
      next false if blocked_conv_ids.include?(r.conversation_id)
      display = derive_display_status(r.inbox_status, draft_map[r.conversation_id]&.status)
      %w[pending generating generated approved failed].include?(display)
    end

    # Article ideas needing review — exclude blocked users
    idea_count = ArticleIdea.joins(:user)
      .where(users: { blocked_at: nil })
      .where(status: %w[pending enriching enriched generating failed]).count

    conv_count + idea_count
  end

  private

  # ─── Article Idea Query Helpers ───

  def build_article_idea_summaries(filter, query = nil)
    # Blocked users' ideas are treated as "skipped" regardless of actual status
    blocked_user_ids = User.where.not(blocked_at: nil).pluck(:id)

    ideas = case filter
    when "all"
      ArticleIdea.all
    when "skipped"
      # Include both genuinely skipped ideas AND blocked users' ideas
      ArticleIdea.where("status = ? OR user_id IN (?)", "skipped", blocked_user_ids)
    when "sent"
      ArticleIdea.where(status: "generated").where.not(user_id: blocked_user_ids)
    else # needs_review — exclude blocked users
      ArticleIdea.where(status: %w[pending enriching enriched failed]).where.not(user_id: blocked_user_ids)
    end

    if query.present?
      q = "%#{ActiveRecord::Base.sanitize_sql_like(query)}%"
      matching_user_ids = User.where("name ILIKE ? OR email_address ILIKE ?", q, q).pluck(:id)
      ideas = ideas.where("user_id IN (?) OR body ILIKE ?", matching_user_ids, q)
    end

    ideas = ideas.includes(:user).order(created_at: :desc)

    ideas.map do |idea|
      # Force "skipped" display for blocked users' ideas
      display_status = idea.user.blocked? ? "skipped" : idea_display_status(idea.status)
      {
        id: "idea_#{idea.id}",
        type: "article_idea",
        label: idea.user.name || idea.user.email_address,
        sub_label: idea.body.truncate(80),
        status: display_status,
        latest_at: idea.created_at.iso8601
      }
    end
  end

  # Map article idea status to inbox display status
  def idea_display_status(status)
    case status
    when "pending", "enriching" then "generating"
    when "enriched" then "pending"
    when "generating" then "generating"
    when "generated" then "sent"
    when "skipped" then "skipped"
    when "failed" then "failed"
    else "pending"
    end
  end

  def compute_unified_counts
    counts = { needs_review: 0, approved: 0, skipped: 0, sending: 0, sent: 0, failed: 0, send_failed: 0, generation_failed: 0, all: 0 }

    # Conversation counts (blocked users' conversations already forced to "skipped" in latest_conversation_statuses)
    latest_conversation_statuses.each_value do |display|
      counts[:all] += 1
      case display
      when "approved" then counts[:approved] += 1
      when "skipped" then counts[:skipped] += 1
      when "sending" then counts[:sending] += 1
      when "sent" then counts[:sent] += 1
      when "failed" then counts[:failed] += 1
      else counts[:needs_review] += 1
      end
    end

    # Article idea counts — blocked users' ideas count as "skipped"
    blocked_user_ids = User.where.not(blocked_at: nil).pluck(:id)
    ArticleIdea.group(:status, :user_id).count.each do |(status, user_id), count|
      counts[:all] += count
      if blocked_user_ids.include?(user_id)
        counts[:skipped] += count
      else
        case status
        when "skipped" then counts[:skipped] += count
        when "generated" then counts[:sent] += count
        when "pending", "enriching", "enriched", "failed"
          counts[:needs_review] += count
        end
      end
    end

    # Compute send vs generation failure counts for retry button visibility
    response_failures = UserEmail.where(email_type: "response", status: "failed")
    counts[:send_failed] = response_failures.where(failed_stage: "sending").count
    counts[:generation_failed] = response_failures.where(failed_stage: "generation").count

    counts
  end
end
