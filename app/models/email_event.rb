class EmailEvent < ApplicationRecord
  # == Data Documentation ==
  # Resend webhook event (sent/delivered/opened/clicked/bounced). Grouped by resend_email_id.
  #
  # == Key Columns ==
  # email_address: string.
  # event_type: string.
  # resend_email_id: string (nullable).
  # mailer_class: string (nullable).
  # subject: string (nullable).
  # clicked_url: string (nullable).
  # payload: jsonb (nullable).
  # user_id: integer (nullable).
  # webhook_id: string (nullable).

  belongs_to :user, optional: true

  EVENT_TYPES = %w[sent delivered bounced complained opened clicked delivery_delayed].freeze

  validates :email_address, presence: true
  validates :event_type, presence: true, inclusion: { in: EVENT_TYPES }

  normalizes :email_address, with: ->(e) { e.strip.downcase }

  scope :bounced, -> { where(event_type: "bounced") }
  scope :complained, -> { where(event_type: "complained") }
  scope :delivered, -> { where(event_type: "delivered") }
  scope :for_email, ->(email) { where(email_address: email.strip.downcase) }
  scope :recent, -> { order(created_at: :desc) }

  # Returns true if this email address has a hard bounce or complaint with no subsequent
  # delivery, open, or click. A click/open after a bounce proves the address is reachable
  # (delayed/soft bounces are common false positives).
  def self.bounced?(email)
    normalized = email.strip.downcase
    last_bad = where(email_address: normalized, event_type: %w[bounced complained])
                 .order(created_at: :desc).first
    return false unless last_bad

    !where(email_address: normalized, event_type: %w[delivered opened clicked])
      .where("created_at > ?", last_bad.created_at).exists?
  end

  # Clear bounces for an email by recording a synthetic "delivered" event
  def self.clear_bounce!(email, cleared_by:)
    create!(
      email_address: email,
      event_type: "delivered",
      payload: { cleared_by: cleared_by, cleared_at: Time.current.iso8601, synthetic: true },
      user_id: User.find_by(email_address: email.strip.downcase)&.id
    )
  end

  # Batch lookup: which of these emails are currently bounced?
  def self.currently_bounced_emails(emails)
    return Set.new if emails.blank?

    normalized = emails.map { |e| e.strip.downcase }.uniq
    result = Set.new

    # Get last bounce/complaint per email
    last_bad = where(email_address: normalized, event_type: %w[bounced complained])
                 .group(:email_address)
                 .select("email_address, MAX(created_at) as last_bad_at")

    last_bad.each do |record|
      has_good_after = where(email_address: record.email_address, event_type: %w[delivered opened clicked])
                         .where("created_at > ?", record.last_bad_at).exists?
      result << record.email_address unless has_good_after
    end

    result
  end

  # ── Aggregate metrics (used by admin deliverability dashboard) ──

  # Global counts by event_type within date range
  def self.aggregate_stats(since:)
    where("created_at >= ?", since).group(:event_type).count
  end

  # Unique emails that had at least one click (not total click events).
  # Matches how Resend calculates click rate.
  def self.unique_clicked_count(since:)
    where("created_at >= ?", since)
      .where(event_type: "clicked")
      .distinct.count(:resend_email_id)
  end

  # Day-by-day counts: { ["2026-02-28", "sent"] => 5, ... }
  def self.daily_breakdown(since:)
    where("created_at >= ?", since)
      .group("DATE(created_at)", :event_type).count
  end

  # Per-mailer counts: { ["DigestMailer_digest", "sent"] => 10, ... }
  def self.mailer_breakdown(since:)
    where("created_at >= ?", since)
      .where.not(mailer_class: nil)
      .group(:mailer_class, :event_type).count
  end

  # ── Click engagement stats (used by admin email stats dashboard) ──

  # Unique emails that had at least one click, grouped by mailer
  def self.unique_clicks_by_mailer(since:)
    where("created_at >= ?", since)
      .where(event_type: "clicked").where.not(mailer_class: nil)
      .group(:mailer_class).distinct.count(:resend_email_id)
  end

  # Sent count grouped by mailer and week
  def self.weekly_sent_by_mailer(since:)
    where("created_at >= ?", since)
      .where(event_type: "sent").where.not(mailer_class: nil)
      .group(:mailer_class, Arel.sql("DATE_TRUNC('week', created_at)::date"))
      .count
  end

  # Unique clicked emails grouped by mailer and week
  def self.weekly_unique_clicks_by_mailer(since:)
    where("created_at >= ?", since)
      .where(event_type: "clicked").where.not(mailer_class: nil)
      .group(:mailer_class, Arel.sql("DATE_TRUNC('week', created_at)::date"))
      .distinct.count(:resend_email_id)
  end

  # Top clicked URLs by unique email count
  def self.top_clicked_urls(since:, limit: 10)
    where("created_at >= ?", since)
      .where(event_type: "clicked").where.not(clicked_url: nil)
      .group(:clicked_url).order(Arel.sql("COUNT(DISTINCT resend_email_id) DESC"))
      .limit(limit)
      .distinct.count(:resend_email_id)
  end

  # Members who received min_emails but never clicked
  def self.unengaged_member_count(since:, min_emails: 5)
    sent_subquery = where("created_at >= ?", since)
      .where(event_type: "sent").where.not(user_id: nil)
      .group(:user_id).having("COUNT(*) >= ?", min_emails)
      .select(:user_id)

    clicked_subquery = where("created_at >= ?", since)
      .where(event_type: "clicked").where.not(user_id: nil)
      .select(:user_id)

    User.where(id: sent_subquery).where.not(id: clicked_subquery).count
  end

  # ── Per-user stats ──

  # Aggregate counts for an email address
  def self.stats_for(email)
    normalized = email.strip.downcase
    counts = where(email_address: normalized).group(:event_type).count
    {
      sent: counts["sent"] || 0,
      delivered: counts["delivered"] || 0,
      opened: counts["opened"] || 0,
      clicked: counts["clicked"] || 0,
      bounced: counts["bounced"] || 0,
      complained: counts["complained"] || 0
    }
  end

  # Per-email timeline grouped by resend_email_id
  # Returns array of hashes, most recent first
  def self.email_log_for(user)
    events = where(user_id: user.id)
               .where.not(resend_email_id: nil)
               .order(created_at: :asc)

    grouped = events.group_by(&:resend_email_id)

    grouped.map do |resend_email_id, email_events|
      sent_event = email_events.find { |e| e.event_type == "sent" }
      delivered_event = email_events.find { |e| e.event_type == "delivered" }
      opened_event = email_events.find { |e| e.event_type == "opened" }
      bounced_event = email_events.find { |e| e.event_type == "bounced" }
      complained_event = email_events.find { |e| e.event_type == "complained" }
      click_events = email_events.select { |e| e.event_type == "clicked" }

      {
        resend_email_id: resend_email_id,
        subject: email_events.map(&:subject).compact.first,
        mailer: email_events.map(&:mailer_class).compact.first,
        sent_at: sent_event&.created_at,
        delivered_at: delivered_event&.created_at,
        opened_at: opened_event&.created_at,
        bounced_at: bounced_event&.created_at,
        complained_at: complained_event&.created_at,
        clicks: click_events.map { |c| { url: c.clicked_url, clicked_at: c.created_at } }
      }
    end.sort_by { |e| e[:sent_at] || Time.at(0) }.reverse
  end
end
