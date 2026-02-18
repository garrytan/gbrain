namespace :deploy do
  desc "Post-deploy smoke test — verifies health, homepage, and post pages load"
  task :smoke, [:url] do |_t, args|
    require "net/http"
    require "json"

    base_url = args[:url]
    abort "Usage: bin/rails deploy:smoke[https://example.com]" unless base_url
    base_url = base_url.chomp("/")

    passed = 0
    failed = 0

    check = ->(name, path, max_seconds: 5) {
      uri = URI("#{base_url}#{path}")
      start = Process.clock_gettime(Process::CLOCK_MONOTONIC)

      http = Net::HTTP.new(uri.host, uri.port)
      http.use_ssl = uri.scheme == "https"
      http.open_timeout = max_seconds
      http.read_timeout = max_seconds

      response = http.request(Net::HTTP::Get.new(uri))
      elapsed = (Process.clock_gettime(Process::CLOCK_MONOTONIC) - start).round(3)

      if response.is_a?(Net::HTTPSuccess)
        if elapsed > max_seconds
          puts "✗ #{name}: #{response.code} but took #{elapsed}s (limit: #{max_seconds}s)"
          failed += 1
        else
          puts "✓ #{name}: #{response.code} in #{elapsed}s"
          passed += 1
        end
        [response, elapsed]
      else
        puts "✗ #{name}: HTTP #{response.code} in #{elapsed}s"
        failed += 1
        [response, elapsed]
      end
    }

    puts "═" * 60
    puts "▶ DEPLOY SMOKE TEST: #{base_url}"
    puts "═" * 60
    puts ""

    # 1. Health check — verifies DB + cache connections
    response, = check.call("Health check", "/health")
    if response.is_a?(Net::HTTPSuccess)
      health = JSON.parse(response.body) rescue {}
      db_status = health.dig("checks", "database", "status")
      puts "  database: #{db_status}" if db_status
    end

    # 2. Homepage — also warms the page cache (doubles as cache warmer)
    check.call("Homepage", "/", max_seconds: 3)

    # 3. RSS feed
    check.call("RSS feed", "/feed.rss")

    # 4. Posts index
    check.call("Posts index", "/posts")

    puts ""
    puts "═" * 60
    if failed > 0
      puts "✗ SMOKE TEST FAILED: #{passed} passed, #{failed} failed"
      puts "═" * 60
      exit 1
    else
      puts "✓ SMOKE TEST PASSED: #{passed}/#{passed} checks"
      puts "═" * 60
    end
  end
end
