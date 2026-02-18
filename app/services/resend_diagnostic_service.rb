# Runs diagnostic checks on Resend email configuration.
# Used by `rake resend:debug` to verify API keys, webhook secrets,
# email event stats, and recent failures.
#
# Usage:
#   ResendDiagnosticService.new.run_all
#
class ResendDiagnosticService
  def run_all
    {
      api_key: check_api_key,
      webhook_secret: check_webhook_secret,
      staging_webhook_secret: check_staging_webhook_secret,
      reply_domain: AppConstants.reply_domain,
      email_event_stats: email_event_stats,
      recent_events: recent_events,
      user_reply_stats: user_reply_stats,
      recent_failures: recent_failures
    }
  end

  def check_api_key
    key = Rails.application.credentials.dig(:resend, :api_key) || ENV["RESEND_API_KEY"]
    return { present: false } unless key.present?

    {
      present: true,
      prefix: key[0..7] + "...",
      length: key.length
    }
  end

  def check_webhook_secret
    secret = Rails.application.credentials.dig(:resend, :webhook_secret)
    {
      present: secret.present?,
      length: secret&.length
    }
  end

  def check_staging_webhook_secret
    secret = Rails.application.credentials.dig(:resend, :staging_webhook_secret)
    {
      present: secret.present?,
      length: secret&.length
    }
  end

  def email_event_stats
    total = EmailEvent.count
    return { total: 0 } if total == 0

    by_type = EmailEvent.group(:event_type).count
    oldest = EmailEvent.minimum(:created_at)
    newest = EmailEvent.maximum(:created_at)

    {
      total: total,
      by_type: by_type,
      oldest: oldest,
      newest: newest
    }
  end

  def recent_events(limit: 10)
    EmailEvent.order(created_at: :desc).limit(limit).map do |event|
      {
        id: event.id,
        event_type: event.event_type,
        email_address: event.email_address,
        mailer_class: event.mailer_class,
        created_at: event.created_at
      }
    end
  end

  def user_reply_stats
    total = UserReply.count
    return { total: 0 } if total == 0

    by_status = UserReply.group(:inbox_status).count
    oldest = UserReply.minimum(:created_at)
    newest = UserReply.maximum(:created_at)

    {
      total: total,
      by_status: by_status,
      oldest: oldest,
      newest: newest
    }
  end

  def recent_failures(limit: 10)
    EmailEvent.where(event_type: %w[bounced complained delivery_delayed])
              .order(created_at: :desc)
              .limit(limit)
              .map do |event|
      {
        id: event.id,
        event_type: event.event_type,
        email_address: event.email_address,
        subject: event.subject,
        created_at: event.created_at
      }
    end
  end
end
