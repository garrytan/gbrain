namespace :resend do
  desc "Run all Resend diagnostics and print report"
  task debug: :environment do
    diag = ResendDiagnosticService.new
    result = diag.run_all

    puts "=" * 60
    puts "RESEND DIAGNOSTICS"
    puts "=" * 60

    # Shared config
    api = result[:api_key]
    if api[:present]
      puts "  API Key:            #{api[:prefix]} (#{api[:length]} chars)"
    else
      puts "  API Key:            MISSING"
    end
    puts "  Rails.env:          #{Rails.env}"

    # Per-environment sections
    result[:environments].each do |env_name, env_data|
      puts ""
      puts "=" * 60
      puts "#{env_name.to_s.upcase} (#{env_data[:sending_domain]})"
      puts "=" * 60

      # Webhook secret (always from production credentials)
      wh = env_data[:webhook_secret]
      status = wh[:present] ? "present (#{wh[:length]} chars)" : "MISSING"
      puts "  Webhook Secret:     #{status} (from #{wh[:source]})"

      # Resend domain verification
      domains = env_data[:resend_domains]
      if domains.is_a?(Hash) && domains[:error]
        puts "  Resend Domains:     ✗ #{domains[:error]}"
      elsif domains.is_a?(Array) && domains.any?
        domains.each do |d|
          status = d[:status] == "verified" ? "✓" : "✗"
          caps = [d[:sending], d[:receiving]].compact.join("/")
          puts "  Resend Domain:      #{status} #{d[:name]} (#{d[:status]}, send=#{d[:sending]}, recv=#{d[:receiving]})"
        end
      else
        puts "  Resend Domains:     ✗ not configured in Resend dashboard"
      end

      # DNS MX records for reply domain (inbound)
      dns = env_data[:dns]
      if dns[:error]
        puts "  Reply MX Records:   ✗ ERROR: #{dns[:error]}"
      elsif dns[:has_mx]
        records = dns[:mx_records].map { |r| "#{r[:priority]} #{r[:host]}" }.join(", ")
        puts "  Reply MX Records:   ✓ #{dns[:domain]} → #{records}"
      else
        puts "  Reply MX Records:   ✗ #{dns[:domain]} — NO MX RECORDS, inbound email will bounce!"
        puts "                      Fix: Add MX record → #{dns[:expected_host]} (priority 10)"
      end

      # Recent emails from Resend API (per-environment)
      emails = env_data[:recent_emails]
      if emails.is_a?(Hash) && emails[:error]
        puts "  Recent Emails:      (API unavailable)"
      elsif emails.is_a?(Array) && emails.any?
        puts "  Recent Emails:      (from Resend API, last #{emails.size})"
        emails.each do |e|
          puts "    [#{e[:created_at]&.slice(0, 19)}] #{e[:last_event]&.ljust(12)} → #{e[:to]} - #{e[:subject]}"
        end
      else
        puts "  Recent Emails:      none sent from @#{env_data[:sending_domain]}"
      end
    end

    # Database stats (blended — from connected database)
    db = result[:db_stats]

    puts ""
    puts "=" * 60
    puts "WEBHOOK EVENTS (from connected database — blended across envs)"
    puts "=" * 60

    stats = db[:email_event_stats]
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

    puts ""
    puts "-" * 60
    puts "USER REPLIES (from connected database — blended across envs)"
    puts "-" * 60
    replies = db[:user_reply_stats]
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

    puts ""
    puts "-" * 60
    puts "RECENT FAILURES (from connected database)"
    puts "-" * 60
    failures = db[:recent_failures]
    if failures.empty?
      puts "  No recent failures."
    else
      failures.each do |f|
        puts "  [#{f[:created_at]}] #{f[:event_type].ljust(12)} #{f[:email_address]} - #{f[:subject]}"
      end
    end

    puts ""
    puts "-" * 60
    puts "RECENT EVENTS (from connected database, last 10)"
    puts "-" * 60
    db[:recent_events].each do |e|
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
