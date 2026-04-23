namespace :emails do
  desc "Fix emails stuck in 'sending' status by checking EmailEvent records"
  task fix_stuck_sending: :environment do
    stuck = UserEmail.where(status: "sending")
    puts "Found #{stuck.count} emails stuck in 'sending' status"
    puts

    fixed = 0
    no_confirmation = 0

    stuck.find_each do |email|
      user = email.user
      next unless user

      # Check if Resend delivered it (webhook may have been missed)
      events = EmailEvent.where(user_id: user.id, event_type: "delivered")
                         .where("created_at >= ?", email.updated_at - 1.hour)

      if events.any?
        email.update!(status: "sent", sent_at: events.first.created_at)
        puts "  [FIXED] Email ##{email.id} (#{user.name}) → marked sent (delivery confirmed by EmailEvent)"
        fixed += 1
      else
        # No delivery confirmation — mark as failed so admin can resend
        email.update!(status: "failed", error_message: "Stuck in sending — no delivery confirmation found. Safe to resend.")
        puts "  [FAILED] Email ##{email.id} (#{user.name}) → marked failed (no delivery confirmation)"
        no_confirmation += 1
      end
    end

    puts
    puts "Done: #{fixed} marked sent, #{no_confirmation} marked failed (can be resent)"
  end

  desc "Fix emails stuck in 'generating' status (>10 min old)"
  task fix_stuck_generating: :environment do
    cutoff = 10.minutes.ago
    stuck = UserEmail.where(status: "generating").where("updated_at < ?", cutoff)
    puts "Found #{stuck.count} emails stuck in 'generating' status (older than 10 min)"
    puts

    stuck.find_each do |email|
      user = email.user
      name = user&.name || "unknown"
      email.update!(status: "failed", error_message: "Stuck in generating for >10 min. Job likely crashed. Regenerate to retry.")
      puts "  [FIXED] Email ##{email.id} (#{name}) → marked failed"
    end

    puts
    puts "Done: #{stuck.count} emails marked as failed (can be regenerated)"
  end

  desc "Send a test event email to a specific address (for spam/deliverability testing)"
  task :send_test_event, [:email] => :environment do |_t, args|
    email = args[:email]
    abort "Usage: rails emails:send_test_event[recipient@example.com]" if email.blank?

    event = Event.order(created_at: :desc).first
    abort "No events found in database" unless event

    user = User.where.not(name: nil).first
    abort "No users found in database" unless user

    # Create temporary records to feed the real mailer pipeline
    run = GenericEmailRun.create!(
      event: event,
      email_type: "initial_invite",
      status: "sending"
    )

    user_email = UserEmail.create!(
      generic_email_run: run,
      user: user,
      email_type: "event_initial_invite",
      status: "sending",
      generated_subject: "You're invited: #{event.name}",
      generated_body: "Hi #{user.name&.split&.first || 'there'}, I'd love for you to join us at #{event.name}.\n\n#{event.event_date&.strftime('%A, %B %d') || 'Date TBD'}\n#{event.location.presence || 'San Francisco'}\n\nWe're bringing together people who care about building a better Bay Area. I think you'd really enjoy this one.\n\n-Garry\nFounder, garryslist.org"
    )

    # Force production URLs so links aren't localhost when run from dev
    ActionMailer::Base.default_url_options = { host: "garryslist.org", protocol: "https" }

    # Bypass dev/staging interceptors so the email actually reaches the test recipient
    ActionMailer::Base.unregister_interceptor(DevRedirectInterceptor) if defined?(DevRedirectInterceptor)
    ActionMailer::Base.unregister_interceptor(StagingRedirectInterceptor) if defined?(StagingRedirectInterceptor)

    puts "Event: #{event.name}"
    puts "Template user: #{user.name}"
    puts "Sending to: #{email}"

    message = GenericEmailMailer.ai_generic_email(user_email)
    message.to = [email]
    message.deliver_now

    # Check delivery status via Resend API
    resend_id = message.message_id&.gsub(/[<>]/, "")
    if resend_id.present?
      puts "Resend ID: #{resend_id}"
      puts "Checking delivery status..."
      5.times do |i|
        sleep 2
        status = Resend::Emails.get(resend_id)
        last_event = status["last_event"] || status[:last_event]
        puts "  [#{(i + 1) * 2}s] Status: #{last_event}"
        break if last_event.in?(%w[delivered bounced complained])
      end
    else
      puts "Warning: Could not capture Resend message ID"
    end

    puts "Done!"
  ensure
    # Clean up temporary records
    user_email&.destroy
    run&.destroy
  end

  desc "Send test event email with spam fixes: no click tracking, https links, branded layout"
  task :send_test_event_v2, [:email] => :environment do |_t, args|
    email = args[:email]
    abort "Usage: rails emails:send_test_event_v2[recipient@example.com]" if email.blank?

    event = Event.order(created_at: :desc).first
    abort "No events found in database" unless event

    user = User.where.not(name: nil).first
    abort "No users found in database" unless user

    run = GenericEmailRun.create!(
      event: event,
      email_type: "initial_invite",
      status: "sending"
    )

    user_email = UserEmail.create!(
      generic_email_run: run,
      user: user,
      email_type: "event_initial_invite",
      status: "sending",
      generated_subject: "You're invited: #{event.name}",
      generated_body: "Hi #{user.name&.split&.first || 'there'}, I'd love for you to join us at #{event.name}.\n\n#{event.event_date&.strftime('%A, %B %d') || 'Date TBD'}\n#{event.location.presence || 'San Francisco'}\n\nWe're bringing together people who care about building a better Bay Area. I think you'd really enjoy this one.\n\n-Garry\nFounder, garryslist.org"
    )

    ActionMailer::Base.default_url_options = { host: "garryslist.org", protocol: "https" }
    ActionMailer::Base.unregister_interceptor(DevRedirectInterceptor) if defined?(DevRedirectInterceptor)
    ActionMailer::Base.unregister_interceptor(StagingRedirectInterceptor) if defined?(StagingRedirectInterceptor)

    puts "Event: #{event.name}"
    puts "Template user: #{user.name}"
    puts "Sending to: #{email}"
    puts "Fixes: no click tracking, https links, branded layout"

    message = GenericEmailMailer.ai_generic_email(user_email)
    message.to = [email]

    # FIX 1: Disable Resend click/open tracking (avoids shared tracking domain in URLs)
    message["X-Resend-Track-Clicks"] = "false"
    message["X-Resend-Track-Opens"] = "false"

    # FIX 2: Force http:// → https:// on all garryslist.org links
    # FIX 3: Wrap HTML part in branded mailer layout (logo + footer)
    layout_header = <<~HTML
      <!DOCTYPE html>
      <html>
        <head>
          <meta http-equiv="Content-Type" content="text/html; charset=utf-8">
          <meta name="viewport" content="width=device-width, initial-scale=1.0">
          <style>
            body { margin: 0; padding: 0; background-color: #F5F3F0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif; font-size: 16px; line-height: 1.5; color: #2F2C27; }
            .email-wrapper { max-width: 560px; margin: 0 auto; padding: 40px 20px; }
            .email-header { text-align: center; padding-bottom: 24px; border-bottom: 1px solid #E2DFDA; margin-bottom: 32px; }
            .email-header img { height: 40px; width: auto; }
            .email-body { padding: 0; }
            .email-body p { margin: 0 0 16px; }
            .email-body a { color: #B04A32; text-decoration: underline; }
            .email-footer { margin-top: 40px; padding-top: 24px; border-top: 1px solid #E2DFDA; font-size: 13px; color: #7A7570; text-align: center; }
          </style>
        </head>
        <body>
          <div class="email-wrapper">
            <div class="email-header">
              <img src="https://garryslist.org/assets/logo.png" alt="Garry's List" height="40">
            </div>
            <div class="email-body">
    HTML

    layout_footer = <<~HTML
            </div>
            <div class="email-footer">
              <p>Garry's List &mdash; A 501(c)(4) civic engagement organization for the Bay Area and California.</p>
            </div>
          </div>
        </body>
      </html>
    HTML

    message.parts.each do |part|
      body = part.body.decoded
      body = body.gsub("http://garryslist.org", "https://garryslist.org")
      if part.content_type.include?("text/html")
        # Strip the existing <html>/<body> wrapper from the ai_event_email template
        inner = body.gsub(/.*<body[^>]*>/m, "").gsub(/<\/body>\s*<\/html>.*/m, "")
        body = layout_header + inner + layout_footer
      end
      part.body = body
    end

    message.deliver_now

    resend_id = message.message_id&.gsub(/[<>]/, "")
    if resend_id.present?
      puts "Resend ID: #{resend_id}"
      puts "Checking delivery status..."
      5.times do |i|
        sleep 2
        status = Resend::Emails.get(resend_id)
        last_event = status["last_event"] || status[:last_event]
        puts "  [#{(i + 1) * 2}s] Status: #{last_event}"
        break if last_event.in?(%w[delivered bounced complained])
      end
    else
      puts "Warning: Could not capture Resend message ID"
    end

    puts "Done!"
  ensure
    user_email&.destroy
    run&.destroy
  end

  desc "Send test event email with visible unsubscribe link (for spam/deliverability testing)"
  task :send_test_event_v3, [:email] => :environment do |_t, args|
    email = args[:email]
    abort "Usage: rails emails:send_test_event_v3[recipient@example.com]" if email.blank?

    event = Event.order(created_at: :desc).first
    abort "No events found in database" unless event

    user = User.where.not(name: nil).first
    abort "No users found in database" unless user

    run = GenericEmailRun.create!(
      event: event,
      email_type: "initial_invite",
      status: "sending"
    )

    user_email = UserEmail.create!(
      generic_email_run: run,
      user: user,
      email_type: "event_initial_invite",
      status: "sending",
      generated_subject: "You're invited: #{event.name}",
      generated_body: "Hi #{user.name&.split&.first || 'there'}, I'd love for you to join us at #{event.name}.\n\n#{event.event_date&.strftime('%A, %B %d') || 'Date TBD'}\n#{event.location.presence || 'San Francisco'}\n\nWe're bringing together people who care about building a better Bay Area. I think you'd really enjoy this one.\n\n-Garry\nFounder, garryslist.org"
    )

    ActionMailer::Base.default_url_options = { host: "garryslist.org", protocol: "https" }
    ActionMailer::Base.unregister_interceptor(DevRedirectInterceptor) if defined?(DevRedirectInterceptor)
    ActionMailer::Base.unregister_interceptor(StagingRedirectInterceptor) if defined?(StagingRedirectInterceptor)

    puts "Event: #{event.name}"
    puts "Template user: #{user.name}"
    puts "Sending to: #{email}"
    puts "Fixes: visible unsubscribe link, https List-Unsubscribe"

    message = GenericEmailMailer.ai_generic_email(user_email)
    message.to = [email]

    # Fix List-Unsubscribe header to use https
    if message["List-Unsubscribe"]
      message["List-Unsubscribe"] = message["List-Unsubscribe"].value.gsub("http://garryslist.org", "https://garryslist.org")
    end

    # Append visible unsubscribe footer to email body
    unsub_html = '<div style="margin-top: 40px; padding-top: 16px; border-top: 1px solid #e0e0e0; font-size: 12px; color: #999;">Unsubscribe from all emails <a href="https://garryslist.org/account" style="color: #999;">here</a>.</div>'
    unsub_text = "\n\nUnsubscribe from all emails here: https://garryslist.org/account"

    message.parts.each do |part|
      body = part.body.decoded
      if part.content_type.include?("text/html")
        body = body.gsub("</body>", "#{unsub_html}</body>")
      elsif part.content_type.include?("text/plain")
        body = body + unsub_text
      end
      part.body = body
    end

    message.deliver_now

    resend_id = message.message_id&.gsub(/[<>]/, "")
    if resend_id.present?
      puts "Resend ID: #{resend_id}"
      puts "Checking delivery status..."
      5.times do |i|
        sleep 2
        status = Resend::Emails.get(resend_id)
        last_event = status["last_event"] || status[:last_event]
        puts "  [#{(i + 1) * 2}s] Status: #{last_event}"
        break if last_event.in?(%w[delivered bounced complained])
      end
    else
      puts "Warning: Could not capture Resend message ID"
    end

    puts "Done!"
  ensure
    user_email&.destroy
    run&.destroy
  end
end
