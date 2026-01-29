namespace :sentry do
  # Sentry Web API convenience tasks for error triage from the terminal.
  # Requires SENTRY_AUTH_TOKEN and SENTRY_ORG/SENTRY_PROJECT env vars.

  def sentry_api(path, method: :get, body: nil)
    require "net/http"
    require "json"

    token = ENV["SENTRY_AUTH_TOKEN"]
    org = ENV["SENTRY_ORG"]
    project = ENV["SENTRY_PROJECT"]

    abort "Missing SENTRY_AUTH_TOKEN env var" unless token
    abort "Missing SENTRY_ORG env var" unless org
    abort "Missing SENTRY_PROJECT env var" unless project

    uri = URI("https://sentry.io/api/0/projects/#{org}/#{project}#{path}")

    http = Net::HTTP.new(uri.host, uri.port)
    http.use_ssl = true

    request = case method
    when :get then Net::HTTP::Get.new(uri)
    when :put then Net::HTTP::Put.new(uri)
    end

    request["Authorization"] = "Bearer #{token}"
    request["Content-Type"] = "application/json"
    request.body = body.to_json if body

    response = http.request(request)

    unless response.is_a?(Net::HTTPSuccess)
      abort "Sentry API error #{response.code}: #{response.body}"
    end

    JSON.parse(response.body)
  end

  desc "List top 10 unresolved Sentry issues"
  task issues: :environment do
    issues = sentry_api("/issues/?query=is:unresolved&sort=date&limit=10")

    if issues.empty?
      puts "No unresolved issues."
      return
    end

    puts "Top #{issues.count} unresolved Sentry issues:"
    puts "-" * 80

    issues.each_with_index do |issue, i|
      count = issue["count"]
      first_seen = Time.parse(issue["firstSeen"]).strftime("%m/%d %H:%M") rescue "?"
      last_seen = Time.parse(issue["lastSeen"]).strftime("%m/%d %H:%M") rescue "?"
      title = issue["title"].truncate(60)

      puts "[#{i + 1}] #{issue['shortId']} (#{count}x) #{title}"
      puts "    First: #{first_seen}  Last: #{last_seen}"
      puts "    #{issue['permalink']}"
      puts ""
    end
  end

  desc "Show details for a Sentry issue"
  task :issue, [:issue_id] => :environment do |_task, args|
    abort "Usage: rake sentry:issue[ISSUE_ID]" unless args[:issue_id]

    issue = sentry_api("/issues/#{args[:issue_id]}/")

    puts "Issue: #{issue['shortId']} - #{issue['title']}"
    puts "Status: #{issue['status']}"
    puts "Count: #{issue['count']} events"
    puts "First seen: #{issue['firstSeen']}"
    puts "Last seen: #{issue['lastSeen']}"
    puts "Link: #{issue['permalink']}"
    puts ""

    # Get latest event for stack trace
    events = sentry_api("/issues/#{args[:issue_id]}/events/?limit=1")
    if events.any?
      event = events.first
      puts "Latest event: #{event['eventID']}"
      puts "Timestamp: #{event['dateCreated']}"

      # Show exception info if available
      exception = event.dig("entries")&.find { |e| e["type"] == "exception" }
      if exception
        values = exception.dig("data", "values") || []
        values.each do |val|
          puts ""
          puts "Exception: #{val['type']}: #{val['value']}"
          frames = val.dig("stacktrace", "frames") || []
          puts "Stack trace (top 10):"
          frames.last(10).reverse.each do |frame|
            file = frame["filename"] || frame["absPath"] || "?"
            line = frame["lineNo"]
            func = frame["function"] || "?"
            puts "  #{file}:#{line} in #{func}"
          end
        end
      end
    end
  end

  desc "Resolve a Sentry issue"
  task :resolve, [:issue_id] => :environment do |_task, args|
    abort "Usage: rake sentry:resolve[ISSUE_ID]" unless args[:issue_id]

    result = sentry_api("/issues/#{args[:issue_id]}/", method: :put, body: { status: "resolved" })
    puts "Resolved: #{result['shortId']} - #{result['title']}"
  end
end
