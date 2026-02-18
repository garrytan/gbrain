namespace :resend do
  desc "Run all Resend diagnostics and print report"
  task debug: :environment do
    diag = ResendDiagnosticService.new
    result = diag.run_all

    puts "=" * 60
    puts "RESEND DIAGNOSTICS"
    puts "=" * 60

    # API Key
    api = result[:api_key]
    if api[:present]
      puts "  API Key:            #{api[:prefix]} (#{api[:length]} chars)"
    else
      puts "  API Key:            MISSING"
    end

    # Webhook secrets
    wh = result[:webhook_secret]
    puts "  Webhook Secret:     #{wh[:present] ? "present (#{wh[:length]} chars)" : 'MISSING'}"

    swh = result[:staging_webhook_secret]
    puts "  Staging WH Secret:  #{swh[:present] ? "present (#{swh[:length]} chars)" : 'not set'}"

    puts "  Reply Domain:       #{result[:reply_domain]}"
    puts "  Rails.env:          #{Rails.env}"

    # Email event stats
    puts ""
    puts "-" * 60
    puts "EMAIL EVENTS"
    puts "-" * 60
    stats = result[:email_event_stats]
    if stats[:total] == 0
      puts "  No email events recorded."
    else
      puts "  Total: #{stats[:total]}"
      puts "  Date range: #{stats[:oldest]} to #{stats[:newest]}"
      puts "  By type:"
      stats[:by_type].sort_by { |_k, v| -v }.each do |type, count|
        puts "    #{type.ljust(20)} #{count}"
      end
    end

    # User reply stats
    puts ""
    puts "-" * 60
    puts "USER REPLIES (inbound)"
    puts "-" * 60
    replies = result[:user_reply_stats]
    if replies[:total] == 0
      puts "  No user replies recorded."
    else
      puts "  Total: #{replies[:total]}"
      puts "  Date range: #{replies[:oldest]} to #{replies[:newest]}"
      puts "  By inbox status:"
      replies[:by_status].sort_by { |_k, v| -v }.each do |status, count|
        puts "    #{(status || 'nil').ljust(20)} #{count}"
      end
    end

    # Recent failures
    puts ""
    puts "-" * 60
    puts "RECENT FAILURES (bounced/complained/delayed)"
    puts "-" * 60
    failures = result[:recent_failures]
    if failures.empty?
      puts "  No recent failures."
    else
      failures.each do |f|
        puts "  [#{f[:created_at]}] #{f[:event_type].ljust(12)} #{f[:email_address]} - #{f[:subject]}"
      end
    end

    # Recent events
    puts ""
    puts "-" * 60
    puts "RECENT EVENTS (last 10)"
    puts "-" * 60
    result[:recent_events].each do |e|
      puts "  [#{e[:created_at]}] #{e[:event_type].ljust(12)} #{e[:email_address]} (#{e[:mailer_class]})"
    end

    puts ""
    puts "=" * 60
  end

  desc "POST simulated webhook to local endpoint"
  task test_webhook: :environment do
    require "net/http"
    require "json"

    port = ENV.fetch("PORT", 3000)
    url = URI("http://localhost:#{port}/webhooks/resend")

    # Simulated email.sent event
    payload = {
      type: "email.sent",
      created_at: Time.current.iso8601,
      data: {
        email_id: "sim-#{SecureRandom.hex(8)}",
        from: "garry@garryslist.org",
        to: ["test-webhook@example.com"],
        subject: "Resend webhook test",
        tags: [{ name: "mailer", value: "TestMailer_webhook_test" }]
      }
    }

    puts "Sending simulated webhook to #{url}..."
    puts "Payload: #{JSON.pretty_generate(payload)}"

    http = Net::HTTP.new(url.host, url.port)
    request = Net::HTTP::Post.new(url.path)
    request["Content-Type"] = "application/json"
    request.body = payload.to_json

    # Note: This will fail signature verification in production mode,
    # which is expected. It tests that the endpoint is reachable and
    # responding.
    response = http.request(request)
    puts ""
    puts "Response: #{response.code} #{response.message}"
    puts "Body: #{response.body}"

    if response.code == "200"
      puts ""
      puts "Webhook endpoint is reachable and processed the request."
      puts "Check EmailEvent table for the test record."
    elsif response.code == "400"
      puts ""
      puts "Webhook returned 400 (expected if signature verification is enabled)."
      puts "The endpoint is reachable. In production, Resend sends signed webhooks."
    else
      puts ""
      puts "Unexpected response code: #{response.code}"
    end
  end

  desc "Send a test email via Resend API (pass email address as arg)"
  task :send_test, [:email] => :environment do |_t, args|
    email = args[:email]
    if email.blank?
      puts "Usage: rake resend:send_test[your@email.com]"
      next
    end

    puts "Sending test email to #{email} via Resend API..."

    begin
      result = Resend::Emails.send({
        from: "Garry's List <garry@garryslist.org>",
        to: [email],
        subject: "[Test] Resend API test from #{Rails.env}",
        html: "<p>This is a test email sent via the Resend API from <strong>#{Rails.env}</strong> environment at #{Time.current}.</p>"
      })

      puts "Sent! Resend email ID: #{result['id']}"
      puts "Check your inbox and run `rake resend:debug` to see the delivery events."
    rescue => e
      puts "Error: #{e.class}: #{e.message}"
    end
  end
end
