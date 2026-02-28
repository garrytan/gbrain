class Admin::InboxController < Admin::BaseController
  after_action :bust_nav_cache, only: %i[skip_reply unskip_reply send_queued retry_failed generate_response]

  def index
    @filter = params[:filter] || "needs_review"

    respond_to do |format|
      format.html
      format.json do
        conv_ids = filtered_conversation_ids(@filter)

        # Search by user name/email or reply from_email
        if params[:q].present?
          conv_ids = search_conversation_ids(conv_ids, params[:q])
        end

        # Counts (before pagination, across all conversations)
        counts = compute_inbox_counts

        # Paginate
        per_page = 25
        page = (params[:page] || 1).to_i
        total_pages = [(conv_ids.length.to_f / per_page).ceil, 1].max
        paginated_ids = conv_ids.slice((page - 1) * per_page, per_page) || []

        items = build_conversation_summaries(paginated_ids)

        render json: {
          items: items,
          counts: counts,
          page: page,
          pages: total_pages,
          has_more: page < total_pages
        }
      end
    end
  end

  # GET /admin/inbox/conversation?id=123
  # Full detail for a single conversation (messages, user context, attachments)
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

  def show
    @user = User.find(params[:id])
    @emails = @user.user_emails.order(created_at: :desc).limit(20)
    @replies = @user.user_replies.order(created_at: :desc).limit(20)
    @thread = (@emails + @replies).sort_by(&:created_at)
  end

  # Batch-send all approved responses
  def send_queued
    approved_responses = UserEmail.where(email_type: "response", status: "approved")

    results = ResendBatchSender.new.send_batch!(approved_responses,
      mailer_method: ->(email) { UserMailer.response(email) },
      on_sent: ->(email) {
        email.in_response_to_reply&.update!(inbox_status: "responded")
      }
    )

    render json: results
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
      render json: { status: "already_exists", response_id: reply.response_email.id }
      return
    end

    reply.update!(inbox_status: "needs_review") if reply.inbox_status == "responded"

    if reply.processing_status == "pending"
      ProcessUserReplyJob.perform_later(reply.id)
    else
      GenerateResponseJob.perform_later(reply.id)
    end

    render json: { status: "generating" }
  end

  def rewrites
    @rewrites = UserEmail.where(email_type: "response")
      .where.not(final_body: nil)
      .includes(:user, :in_response_to_reply)
      .order(updated_at: :desc)
      .limit(50)
  end

  private

  def filtered_conversation_ids(filter)
    statuses = latest_conversation_statuses
    case filter
    when "all"
      statuses.keys
    when "sent"
      statuses.select { |_, s| s == "sent" }.keys
    when "skipped"
      statuses.select { |_, s| s == "skipped" }.keys
    else # needs_review — actionable conversations
      statuses.select { |_, s| %w[pending generating generated approved failed].include?(s) }.keys
    end
  end

  def search_conversation_ids(conv_ids, query)
    return conv_ids if conv_ids.empty?
    q = "%#{ActiveRecord::Base.sanitize_sql_like(query)}%"
    matching_user_ids = User.where("name ILIKE ? OR email_address ILIKE ?", q, q).pluck(:id)
    UserReply.where(conversation_id: conv_ids)
      .where("user_id IN (?) OR from_email ILIKE ?", matching_user_ids, q)
      .distinct.pluck(:conversation_id)
  end

  def compute_inbox_counts
    counts = { needs_review: 0, approved: 0, skipped: 0, sending: 0, sent: 0, failed: 0, all: 0 }
    latest_conversation_statuses.each_value do |display|
      counts[:all] += 1
      case display
      when "approved" then counts[:approved] += 1
      when "skipped" then counts[:skipped] += 1
      when "sending" then counts[:sending] += 1
      when "sent" then counts[:sent] += 1
      when "failed" then counts[:failed] += 1
      else counts[:needs_review] += 1 # pending, generated, generating
      end
    end
    counts
  end

  def build_conversation_summaries(conv_ids)
    return [] if conv_ids.empty?

    # Latest reply per conversation (for status + display info)
    latest_replies = UserReply.select(
      "DISTINCT ON (conversation_id) id, conversation_id, user_id, from_email, inbox_status, subject, received_at, created_at"
    ).where(conversation_id: conv_ids)
     .order(Arel.sql("conversation_id, COALESCE(received_at, created_at) DESC"))

    # Latest response draft per conversation (for status derivation)
    latest_drafts = UserEmail.select(
      "DISTINCT ON (conversation_id) conversation_id, status"
    ).where(conversation_id: conv_ids, email_type: "response")
     .order(Arel.sql("conversation_id, created_at DESC"))
    draft_map = latest_drafts.index_by(&:conversation_id)

    # First outbound email per conversation (for user context)
    first_emails = UserEmail.select(
      "DISTINCT ON (conversation_id) conversation_id, user_id"
    ).where(conversation_id: conv_ids)
     .where.not(email_type: "response")
     .order(Arel.sql("conversation_id, created_at ASC"))
    first_email_map = first_emails.index_by(&:conversation_id)

    # Batch load users
    user_ids = (latest_replies.map(&:user_id) + first_emails.map(&:user_id)).compact.uniq
    users_by_id = User.where(id: user_ids).select(:id, :name, :email_address).index_by(&:id)

    replies_by_conv = latest_replies.index_by(&:conversation_id)

    conv_ids.filter_map do |conv_id|
      reply = replies_by_conv[conv_id]
      next unless reply

      # Prefer user from first outbound email, fall back to reply user
      first_email = first_email_map[conv_id]
      user = first_email ? users_by_id[first_email.user_id] : users_by_id[reply.user_id]
      cold_from = reply.from_email

      status = derive_display_status(reply.inbox_status, draft_map[conv_id]&.status)
      latest_at = (reply.received_at || reply.created_at)

      {
        id: conv_id,
        label: user&.name || user&.email_address || cold_from || "Unknown sender",
        sub_label: user&.email_address || cold_from || "",
        status: status,
        latest_at: latest_at&.iso8601
      }
    end.sort_by { |c| c[:latest_at] || "" }.reverse
  end

  # Latest display status per conversation, memoized per request.
  # Used by both filtered_conversation_ids and compute_inbox_counts
  # to ensure filtering and counting are always consistent.
  def latest_conversation_statuses
    @latest_conversation_statuses ||= begin
      # Latest reply per conversation via DISTINCT ON
      latest_replies = UserReply.select(
        "DISTINCT ON (conversation_id) conversation_id, inbox_status"
      ).where.not(conversation_id: nil)
       .order(Arel.sql("conversation_id, COALESCE(received_at, created_at) DESC"))

      # Latest response draft per conversation
      latest_drafts = UserEmail.select(
        "DISTINCT ON (conversation_id) conversation_id, status"
      ).where(email_type: "response")
       .where.not(conversation_id: nil)
       .order(Arel.sql("conversation_id, created_at DESC"))

      draft_map = latest_drafts.index_by(&:conversation_id)

      latest_replies.each_with_object({}) do |r, map|
        map[r.conversation_id] = derive_display_status(r.inbox_status, draft_map[r.conversation_id]&.status)
      end
    end
  end

  # Replicate frontend deriveStatus logic (instance method delegates to class method)
  def derive_display_status(inbox_status, draft_status)
    self.class.derive_display_status(inbox_status, draft_status)
  end

  # Pure function — no instance state. Class method so BaseController can reuse it
  # for the nav badge count without instantiating an InboxController.
  def self.derive_display_status(inbox_status, draft_status)
    case inbox_status
    when "skipped" then "skipped"
    when "approved" then "approved"
    when "responded" then "sent"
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

  # Count conversations needing review using derived display status.
  # Called by BaseController for the nav badge (cached 5min).
  def self.needs_review_count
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

    latest_replies.count do |r|
      display = derive_display_status(r.inbox_status, draft_map[r.conversation_id]&.status)
      %w[pending generating generated approved failed].include?(display)
    end
  end

  # Derive status from a full conversation hash (for detail endpoint)
  def derive_server_status(conv)
    inbound = conv[:messages].select { |m| m[:direction] == "inbound" }
    last_reply = inbound.last

    return "skipped" if last_reply&.dig(:inbox_status) == "skipped"
    return "approved" if last_reply&.dig(:inbox_status) == "approved"
    return "sent" if last_reply&.dig(:inbox_status) == "responded"

    drafts = conv[:messages].select { |m| m[:direction] == "draft" }
    last_draft = drafts.last
    return "pending" unless last_draft

    case last_draft[:status]
    when "generating" then "generating"
    when "approved" then "approved"
    when "sending" then "sending"
    when "sent" then "sent"
    when "failed" then "failed"
    else "generated"
    end
  end

  def build_conversations(conv_ids)
    return [] if conv_ids.empty?

    # 2 queries, no N+1
    emails = UserEmail.where(conversation_id: conv_ids)
      .includes(:user)
      .order(:created_at)
    replies = UserReply.where(conversation_id: conv_ids)
      .includes(:response_email, email_attachments: { file_attachment: :blob })
      .order(:created_at)

    # Load user context for all users involved
    user_ids = (emails.map(&:user_id) + replies.map(&:user_id)).uniq
    users_by_id = User.where(id: user_ids)
      .includes(:applicant_screening, :social_connections, :memories, :membership)
      .index_by(&:id)

    # Batch preload delivery events for sent emails (1 query, no N+1)
    sent_ids = emails.filter_map(&:sent_message_id)
    delivery_events_by_id = if sent_ids.any?
      EmailEvent.where(resend_email_id: sent_ids)
        .order(:created_at)
        .group_by(&:resend_email_id)
    else
      {}
    end

    # Group by conversation
    emails_by_conv = emails.group_by(&:conversation_id)
    replies_by_conv = replies.group_by(&:conversation_id)

    conversations = conv_ids.map do |conv_id|
      conv_emails = emails_by_conv[conv_id] || []
      conv_replies = replies_by_conv[conv_id] || []

      # Find the primary user (from the first outbound email, or first reply)
      first_email = conv_emails.first
      user = first_email ? users_by_id[first_email.user_id] : users_by_id[conv_replies.first&.user_id]

      # Cold inbound emails may have no user — use from_email for display
      screening = user&.applicant_screening
      has_needs_review = conv_replies.any? { |r| r.inbox_status == "needs_review" }

      # Build chronological message list
      messages = []

      conv_emails.each do |email|
        next if email.email_type == "response" && email.status != "sent"

        msg = {
          direction: "outbound",
          from: "garry@garryslist.org",
          to: [user&.email_address || cold_from],
          subject: email.subject,
          body: email.body,
          timestamp: email.created_at.iso8601,
          email_type: email.email_type
        }

        # Include delivery events for sent emails
        if email.sent_message_id.present?
          events = delivery_events_by_id[email.sent_message_id] || []
          msg[:delivery_events] = events.map { |e| { event_type: e.event_type, at: e.created_at.iso8601 } }
        end

        messages << msg
      end

      conv_replies.each do |reply|
        msg = {
          direction: "inbound",
          from: reply.from_email,
          to: reply.to_addresses.presence || [],
          cc: reply.cc_addresses.presence || [],
          subject: reply.subject,
          body: reply.extracted_body || reply.raw_body,
          html_body: resolve_html_body(reply),
          timestamp: reply.received_at&.iso8601 || reply.created_at.iso8601,
          inbox_status: reply.inbox_status,
          reply_id: reply.id
        }

        if reply.email_attachments.any?
          msg[:attachments] = reply.email_attachments.map do |att|
            {
              id: att.id,
              filename: att.filename,
              content_type: att.content_type,
              byte_size: att.byte_size,
              url: att.public_url,
              large_url: att.image? ? att.large_url : nil,
              visual_description: att.visual_description,
              processing_status: att.processing_status
            }
          end
        end

        messages << msg

        # Attach response draft if exists
        if reply.response_email
          resp = reply.response_email
          admin_name = current_user.first_name
          messages << {
            direction: "draft",
            body: UserEmail.resolve_signoff_in(resp.body, admin_name),
            generated_body: UserEmail.resolve_signoff_in(resp.generated_body, admin_name),
            final_body: resp.final_body.present? ? UserEmail.resolve_signoff_in(resp.final_body, admin_name) : nil,
            status: resp.status,
            response_id: resp.id,
            default_to: [reply.from_email].compact,
            default_cc: reply.other_recipients,
            default_subject: "Re: #{reply.subject}",
            final_to: resp.final_to.presence,
            final_cc: resp.final_cc.presence,
            final_bcc: resp.final_bcc.presence,
            final_subject: resp.final_subject
          }
        end
      end

      messages.sort_by! { |m| m[:timestamp] || "" }

      latest_at = (conv_replies.map { |r| r.received_at || r.created_at } +
                   conv_emails.map(&:created_at)).compact.max

      # Determine subject from latest reply or first email
      conv_subject = conv_replies.last&.subject || conv_emails.first&.subject

      # For cold inbound, derive display info from the reply
      cold_from = conv_replies.first&.from_email

      user_data = if user
        membership = user.membership
        {
          id: user.id,
          name: user.name || user.email_address,
          email: user.email_address,
          affinity_score: screening&.affinity_score,
          admin_rating: user.admin_rating != User::DEFAULT_ADMIN_RATING ? user.admin_rating : nil,
          admin_summary: screening&.admin_summary,
          membership_status: membership&.status,
          social_connections: user.social_connections.map { |sc|
            { provider: sc.provider, username: sc.username, profile_url: sc.profile_url, verified: sc.verified_at.present? }
          },
          memories: user.memories.active.high_confidence.order(created_at: :desc).limit(5).map { |m|
            { category: m.category, content: m.content }
          },
          blocked: user.blocked?,
          location: membership&.location,
          applied_at: membership&.applied_at&.iso8601,
          approved_at: membership&.approved_at&.iso8601,
          lifetime: membership&.lifetime?,
          recommendation: screening&.recommendation,
          affinity_reasoning: screening&.affinity_reasoning,
          flags: screening&.flags,
          essays: membership ? {
            why_join: membership.why_join,
            civic_issues: membership.civic_issues,
            most_broken: membership.most_broken,
            influential_leader: membership.influential_leader,
            grew_up: membership.grew_up,
            civic_anger_story: membership.civic_anger_story
          } : nil
        }
      else
        {
          id: nil,
          name: cold_from || "Unknown sender",
          email: cold_from,
          affinity_score: nil,
          admin_summary: nil,
          membership_status: nil,
          blocked: false,
          social_connections: [],
          memories: []
        }
      end

      {
        conversation_id: conv_id,
        user: user_data,
        latest_at: latest_at&.iso8601,
        subject: conv_subject,
        has_needs_review: has_needs_review,
        messages: messages
      }
    end.compact

    # Sort by latest_at desc
    conversations.sort_by { |c| c[:latest_at] || "" }.reverse
  end

  def resolve_html_body(reply)
    raw_html = reply.html_body.presence
    # For old records (pre-Feb 16 migration) where html_body is nil but body contains HTML
    plain_body = reply.extracted_body || reply.raw_body
    raw_html ||= plain_body if looks_like_html?(plain_body)
    raw_html ? sanitize_html(raw_html) : nil
  end

  def looks_like_html?(text)
    text.present? && text.match?(/<[a-z][^>]*>/i)
  end

  def sanitize_html(html)
    # Pre-strip elements whose TEXT content leaks through Rails sanitize
    # (sanitize strips the tag but keeps inner text — CSS rules become visible)
    doc = Nokogiri::HTML.fragment(html)
    doc.css("style, script, link").remove
    doc.xpath("//comment()").remove

    ActionController::Base.helpers.sanitize(doc.to_html,
      tags: %w[p br div span a b i em strong ul ol li blockquote pre code h1 h2 h3 h4 h5 h6 img hr table tr td th thead tbody],
      attributes: %w[href src alt class style target rel])
  end
end
