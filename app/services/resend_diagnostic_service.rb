# Runs diagnostic checks on Resend email configuration.
# Used by `rake resend:debug` to verify API keys, webhook secrets,
# email event stats, and recent failures.
#
#   OUTPUT STRUCTURE
#
#   run_all → {
#     api_key:       { present:, prefix:, length: },
#     environments: {
#       production: {
#         reply_domain:, sending_domains:, webhook_secret:,
#         dns:, resend_domains:, recent_emails:
#       },
#       staging: { ... same ... }
#     },
#     db_stats: {                    # from connected database (blended)
#       email_event_stats:, recent_events:,
#       user_reply_stats:, recent_failures:
#     }
#   }
#
# Usage:
#   ResendDiagnosticService.new.run_all
#
class ResendDiagnosticService
  ENVIRONMENTS = {
    production: {
      sending_domains: %w[
        mail.garryslist.org
        news.garryslist.org
        events.garryslist.org
        notify.garryslist.org
      ],
      reply_domain: "reply.garryslist.org",
      webhook_secret_key: :webhook_secret
    },
    staging: {
      sending_domains: %w[
        mail.garryslist.dev
        news.garryslist.dev
        events.garryslist.dev
        notify.garryslist.dev
      ],
      reply_domain: "reply.garryslist.dev",
      webhook_secret_key: :staging_webhook_secret
    }
  }.freeze

  EXPECTED_MX_HOST = "inbound-smtp.us-east-1.amazonaws.com"

  def run_all
    resend_domains = fetch_resend_domains
    resend_emails = fetch_resend_emails

    {
      api_key: check_api_key,
      environments: ENVIRONMENTS.transform_values do |config|
        check_environment(config, resend_domains, resend_emails)
      end,
      db_stats: {
        email_event_stats: email_event_stats,
        recent_events: recent_events,
        user_reply_stats: user_reply_stats,
        recent_failures: recent_failures
      }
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

  def check_environment(config, resend_domains, resend_emails)
    {
      sending_domains: config[:sending_domains],
      reply_domain: config[:reply_domain],
      webhook_secret: check_webhook_secret(config[:webhook_secret_key]),
      dns: check_reply_domain_dns(config[:reply_domain]),
      resend_domains: extract_resend_domains(config, resend_domains),
      recent_emails: extract_recent_emails(config[:sending_domains], resend_emails)
    }
  end

  def check_webhook_secret(credential_key)
    secret = production_credentials&.dig(:resend, credential_key)
    {
      present: secret.present?,
      length: secret&.length,
      source: production_credentials ? "production credentials" : "unavailable"
    }
  end

  def check_reply_domain_dns(domain)
    require "resolv"
    resolver = Resolv::DNS.new
    mx_records = resolver.getresources(domain, Resolv::DNS::Resource::IN::MX)
    {
      domain: domain,
      has_mx: mx_records.any?,
      mx_records: mx_records.map { |r| { priority: r.preference, host: r.exchange.to_s } },
      expected_host: EXPECTED_MX_HOST
    }
  rescue Resolv::ResolvError, Resolv::ResolvTimeout => e
    { domain: domain, has_mx: false, mx_records: [], error: e.message }
  ensure
    resolver&.close
  end

  # Resend API: domain verification + capabilities
  def fetch_resend_domains
    response = Resend::Domains.list
    Array(response&.dig(:data) || response&.dig("data"))
  rescue => e
    Rails.logger.warn("[ResendDiagnostic] Failed to fetch domains: #{e.class}: #{e.message}")
    nil
  end

  def extract_resend_domains(config, all_domains)
    return { error: "API unavailable" } unless all_domains

    relevant = config[:sending_domains] + [config[:reply_domain]]
    domains = all_domains.select { |d| relevant.include?(d["name"]) }
    domains.map do |d|
      {
        name: d["name"],
        status: d["status"],
        sending: d.dig("capabilities", "sending"),
        receiving: d.dig("capabilities", "receiving")
      }
    end
  end

  # Resend API: recent emails split by sending domain
  def fetch_resend_emails
    response = Resend::Emails.list
    Array(response&.dig(:data) || response&.dig("data"))
  rescue => e
    Rails.logger.warn("[ResendDiagnostic] Failed to fetch emails: #{e.class}: #{e.message}")
    nil
  end

  def extract_recent_emails(sending_domains, all_emails, limit: 5)
    return { error: "API unavailable" } unless all_emails

    all_emails
      .select { |e| sending_domains.any? { |d| e["from"].to_s.include?("@#{d}") } }
      .first(limit)
      .map do |e|
        {
          to: Array(e["to"]).first,
          subject: e["subject"],
          last_event: e["last_event"],
          created_at: e["created_at"]
        }
      end
  end

  # Database queries (from whatever DB is connected)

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

  private

  # Always read webhook secrets from production credentials, since that's
  # where they live regardless of which RAILS_ENV we're running in.
  def production_credentials
    @production_credentials ||= begin
      key_path = Rails.root.join("config/credentials/production.key")
      enc_path = Rails.root.join("config/credentials/production.yml.enc")

      if key_path.exist? && enc_path.exist?
        ActiveSupport::EncryptedConfiguration.new(
          config_path: enc_path,
          key_path: key_path,
          env_key: "RAILS_MASTER_KEY",
          raise_if_missing_key: false
        ).config
      end
    end
  end
end
