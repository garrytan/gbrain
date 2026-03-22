# Conversation-specific query logic extracted from InboxController.
# Handles UserReply/UserEmail conversation summaries, filtering, and search.
#
# InboxController includes this concern for conversation queries while
# adding article idea queries separately.
module InboxConversationQuery
  extend ActiveSupport::Concern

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
        type: "conversation",
        label: user&.name || user&.email_address || cold_from || "Unknown sender",
        sub_label: user&.email_address || cold_from || "",
        status: status,
        latest_at: latest_at&.iso8601
      }
    end.sort_by { |c| c[:latest_at] || "" }.reverse
  end

  # Latest display status per conversation, memoized per request.
  # Excludes outreach conversations — those are managed in the membership review UI.
  def latest_conversation_statuses
    @latest_conversation_statuses ||= begin
      # Outreach conversations belong in membership review, not the inbox
      outreach_conv_ids = Membership.where.not(outreach_conversation_id: nil).select(:outreach_conversation_id)

      latest_replies = UserReply.select(
        "DISTINCT ON (conversation_id) conversation_id, inbox_status"
      ).where.not(conversation_id: nil)
       .where.not(conversation_id: outreach_conv_ids)
       .order(Arel.sql("conversation_id, COALESCE(received_at, created_at) DESC"))

      latest_drafts = UserEmail.select(
        "DISTINCT ON (conversation_id) conversation_id, status"
      ).where(email_type: "response")
       .where.not(conversation_id: nil)
       .order(Arel.sql("conversation_id, created_at DESC"))

      draft_map = latest_drafts.index_by(&:conversation_id)

      # Build the status map from latest replies
      map = latest_replies.each_with_object({}) do |r, m|
        m[r.conversation_id] = derive_display_status(r.inbox_status, draft_map[r.conversation_id]&.status)
      end

      # Auto-skip conversations belonging to blocked users. Uses partial index on users.blocked_at.
      blocked_conv_ids = UserReply.joins(:user)
        .where.not(users: { blocked_at: nil })
        .where.not(conversation_id: nil)
        .distinct.pluck(:conversation_id)
      blocked_conv_ids.each { |id| map[id] = "skipped" if map.key?(id) }

      map
    end
  end

  # Replicate frontend deriveStatus logic
  def derive_display_status(inbox_status, draft_status)
    self.class.derive_display_status(inbox_status, draft_status)
  end

  # Derive status from a full conversation hash (for detail endpoint)
  def derive_server_status(conv)
    inbound = conv[:messages].select { |m| m[:direction] == "inbound" }
    last_reply = inbound.last

    return "skipped" if last_reply&.dig(:inbox_status) == "skipped"
    return "approved" if last_reply&.dig(:inbox_status) == "approved"
    return "sent" if last_reply&.dig(:inbox_status) == "responded"
    return "generating" if last_reply&.dig(:inbox_status) == "generating"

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

    emails = UserEmail.where(conversation_id: conv_ids)
      .includes(:user)
      .order(:created_at)
    replies = UserReply.where(conversation_id: conv_ids)
      .includes(:response_email, email_attachments: { file_attachment: :blob })
      .order(:created_at)

    user_ids = (emails.map(&:user_id) + replies.map(&:user_id)).uniq
    users_by_id = User.where(id: user_ids)
      .includes(:applicant_screening, :social_connections, :memories, :membership)
      .index_by(&:id)

    sent_ids = emails.filter_map(&:sent_message_id)
    delivery_events_by_id = if sent_ids.any?
      EmailEvent.where(resend_email_id: sent_ids)
        .order(:created_at)
        .group_by(&:resend_email_id)
    else
      {}
    end

    emails_by_conv = emails.group_by(&:conversation_id)
    replies_by_conv = replies.group_by(&:conversation_id)

    conversations = conv_ids.map do |conv_id|
      conv_emails = emails_by_conv[conv_id] || []
      conv_replies = replies_by_conv[conv_id] || []

      first_email = conv_emails.first
      user = first_email ? users_by_id[first_email.user_id] : users_by_id[conv_replies.first&.user_id]

      screening = user&.applicant_screening
      has_needs_review = conv_replies.any? { |r| r.inbox_status == "needs_review" }

      messages = []

      conv_emails.each do |email|
        next if email.email_type.in?(%w[response reminder]) && email.status != "sent"

        msg = {
          direction: "outbound",
          from: "garry@#{AppConstants.email_domain(:transactional)}",
          to: [user&.email_address || cold_from],
          subject: email.subject,
          body: email.body,
          timestamp: email.created_at.iso8601,
          email_type: email.email_type,
          email_id: email.id
        }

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
            default_to: [user&.email_address || reply.from_email].compact,
            default_cc: reply.other_recipients,
            default_subject: "Re: #{reply.subject}",
            final_to: resp.final_to.presence,
            final_cc: resp.final_cc.presence,
            final_bcc: resp.final_bcc.presence,
            final_subject: resp.final_subject
          }
        end
      end

      # Inject active reminder drafts (not yet sent/bounced/skipped)
      conv_emails.select { |e| e.email_type == "reminder" && !e.status.in?(%w[sent bounced skipped]) }.each do |reminder|
        admin_name = current_user.first_name
        cold_from = conv_replies.first&.from_email
        messages << {
          direction: "reminder_draft",
          body: UserEmail.resolve_signoff_in(reminder.body, admin_name),
          generated_body: UserEmail.resolve_signoff_in(reminder.generated_body, admin_name),
          final_body: reminder.final_body.present? ? UserEmail.resolve_signoff_in(reminder.final_body, admin_name) : nil,
          status: reminder.status,
          response_id: reminder.id,
          reminder_for_email_id: reminder.reminder_for_email_id,
          default_to: reminder.final_to.presence || [user&.email_address || cold_from].compact,
          default_cc: reminder.final_cc.presence || [],
          default_subject: reminder.final_subject.presence || "Re: #{conv_replies.last&.subject || conv_emails.first&.subject}",
          final_to: reminder.final_to.presence,
          final_cc: reminder.final_cc.presence,
          final_bcc: reminder.final_bcc.presence,
          final_subject: reminder.final_subject,
          timestamp: reminder.created_at.iso8601
        }
      end

      messages.sort_by! { |m| m[:timestamp] || "" }

      latest_at = (conv_replies.map { |r| r.received_at || r.created_at } +
                   conv_emails.map(&:created_at)).compact.max

      conv_subject = conv_replies.last&.subject || conv_emails.first&.subject
      cold_from = conv_replies.first&.from_email

      user_data = build_user_data(user, screening, cold_from)

      {
        conversation_id: conv_id,
        user: user_data,
        latest_at: latest_at&.iso8601,
        subject: conv_subject,
        has_needs_review: has_needs_review,
        messages: messages
      }
    end.compact

    conversations.sort_by { |c| c[:latest_at] || "" }.reverse
  end

  def build_user_data(user, screening, cold_from)
    if user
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
  end

  def resolve_html_body(reply)
    raw_html = reply.html_body.presence
    plain_body = reply.extracted_body || reply.raw_body
    raw_html ||= plain_body if looks_like_html?(plain_body)
    return nil unless raw_html

    html = sanitize_html(raw_html)
    convert_markdown_links(html)
  end

  # Convert markdown [text](url) patterns to <a> tags in sanitized HTML.
  # Only matches http/https URLs to prevent javascript: injection.
  def convert_markdown_links(html)
    html.gsub(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/) do
      text = Regexp.last_match(1)
      url = Regexp.last_match(2)
      %(<a href="#{ERB::Util.html_escape(url)}" target="_blank" rel="noopener noreferrer">#{ERB::Util.html_escape(text)}</a>)
    end
  end

  def looks_like_html?(text)
    text.present? && text.match?(/<[a-z][^>]*>/i)
  end

  def sanitize_html(html)
    doc = Nokogiri::HTML.fragment(html)
    doc.css("style, script, link").remove
    doc.xpath("//comment()").remove

    ActionController::Base.helpers.sanitize(doc.to_html,
      tags: %w[p br div span a b i em strong ul ol li blockquote pre code h1 h2 h3 h4 h5 h6 img hr table tr td th thead tbody],
      attributes: %w[href src alt class style target rel])
  end
end
