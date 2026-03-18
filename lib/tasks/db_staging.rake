namespace :db do
  namespace :staging do
    STAGING_DIR = File.expand_path("~/.garryslist/staging_db")
    STAGING_PID_FILE = File.join(STAGING_DIR, "proxy.pid")
    STAGING_CREDS_FILE = File.join(STAGING_DIR, "credentials_url")
    STAGING_PROXY_PORT = 16381
    STAGING_CLUSTER_ID = "9g6y30w4j9krv5ml"

    desc "Start the staging database proxy"
    task :start do
      if staging_proxy_running?
        pid = find_staging_proxy_pid
        puts "Proxy already running (PID: #{pid}), restarting..."
        stop_staging_proxy!(pid)
      end

      # Ensure credentials are cached
      unless File.exist?(STAGING_CREDS_FILE)
        puts "Fetching staging database credentials..."
        fetch_staging_credentials!
      end

      puts "Starting fly mpg proxy on port #{STAGING_PROXY_PORT}..."

      # Ensure global state directory exists
      FileUtils.mkdir_p(STAGING_DIR)

      # Start proxy in background
      pid = spawn(
        "fly", "mpg", "proxy", STAGING_CLUSTER_ID, "-p", STAGING_PROXY_PORT.to_s,
        out: "/dev/null",
        err: "/dev/null"
      )
      Process.detach(pid)

      File.write(STAGING_PID_FILE, pid.to_s)

      # Wait for proxy to be ready
      print "Waiting for proxy"
      proxy_ready = false
      10.times do
        sleep 0.5
        print "."
        if staging_port_open?(STAGING_PROXY_PORT)
          proxy_ready = true
          break
        end
      end

      if proxy_ready
        puts " ready!"
        puts ""
        puts "=" * 60
        puts "Staging DB proxy running on localhost:#{STAGING_PROXY_PORT}"
        puts "PID: #{pid}"
        puts ""
        puts "Usage:"
        puts "  STAGING_DB=1 bin/rails runner \"puts User.count\""
        puts "  STAGING_DB=1 bin/rails console"
        puts ""
        puts "Stop with: bin/rails db:staging:stop"
        puts "=" * 60
      end

      unless proxy_ready
        puts " failed!"
        puts "ERROR: Proxy did not start. Check 'fly auth whoami' and try again."
        File.delete(STAGING_PID_FILE) if File.exist?(STAGING_PID_FILE)
        exit 1
      end
    end

    desc "Stop the staging database proxy"
    task :stop do
      pid = find_staging_proxy_pid

      unless pid
        puts "No proxy running"
        File.delete(STAGING_PID_FILE) if File.exist?(STAGING_PID_FILE)
        next
      end

      stop_staging_proxy!(pid)
    end

    desc "Check staging database proxy status"
    task :status do
      if staging_proxy_running?
        pid = find_staging_proxy_pid
        pid_info = pid ? " (PID: #{pid}, port: #{STAGING_PROXY_PORT})" : " (port: #{STAGING_PROXY_PORT})"
        puts "Proxy RUNNING#{pid_info}"
        puts ""
        puts "Usage: STAGING_DB=1 bin/rails runner \"...\""
      else
        puts "Proxy NOT RUNNING"
        puts ""
        puts "Start with: bin/rails db:staging:start"
      end
    end

    desc "Fetch and cache staging database credentials"
    task :credentials do
      fetch_staging_credentials!
      puts "Credentials cached to #{STAGING_CREDS_FILE}"
    end

    desc "Clear cached staging database credentials"
    task :clear_credentials do
      if File.exist?(STAGING_CREDS_FILE)
        File.delete(STAGING_CREDS_FILE)
        puts "Credentials cleared."
      else
        puts "No cached credentials."
      end
    end

    private

    def stop_staging_proxy!(pid)
      puts "Stopping proxy (PID: #{pid})..."
      begin
        Process.kill("TERM", pid)
        sleep 0.5
        Process.kill("KILL", pid) if staging_process_running?(pid)
      rescue Errno::ESRCH
        # Process already gone
      end
      File.delete(STAGING_PID_FILE) if File.exist?(STAGING_PID_FILE)
      puts "Proxy stopped."
    end

    def staging_proxy_running?
      staging_port_open?(STAGING_PROXY_PORT)
    end

    def find_staging_proxy_pid
      if File.exist?(STAGING_PID_FILE)
        pid = File.read(STAGING_PID_FILE).strip.to_i
        return pid if staging_process_running?(pid)
      end
      # PID file stale or missing — find real PID from port
      output = `lsof -ti:#{STAGING_PROXY_PORT} 2>/dev/null`.strip
      output.empty? ? nil : output.lines.first.strip.to_i
    end

    def staging_process_running?(pid)
      Process.kill(0, pid)
      true
    rescue Errno::ESRCH, Errno::EPERM
      false
    end

    def staging_port_open?(port)
      require "socket"
      socket = TCPSocket.new("127.0.0.1", port)
      socket.close
      true
    rescue Errno::ECONNREFUSED, Errno::EHOSTUNREACH
      false
    end

    def fetch_staging_credentials!
      puts "Running: fly ssh console -a garryslist-staging -C 'printenv DATABASE_URL'"
      output = `fly ssh console -a garryslist-staging -C 'printenv DATABASE_URL' 2>&1`

      # Find the database URL line (starts with postgres:// or postgis://)
      url = output.lines.find { |line| line.strip =~ /^postg(res|resql|is):\/\// }&.strip

      if url.nil? || url.empty?
        puts "ERROR: Could not fetch DATABASE_URL from staging."
        puts "Output was: #{output}"
        puts "Make sure you're logged in: fly auth whoami"
        exit 1
      end

      # Parse the URL and replace host with localhost proxy
      normalized_url = url.sub(/^postg(resql|is):/, "postgres:")
      uri = URI.parse(normalized_url)
      proxy_url = "postgres://#{uri.user}:#{uri.password}@127.0.0.1:#{STAGING_PROXY_PORT}#{uri.path}"

      FileUtils.mkdir_p(STAGING_DIR)
      File.write(STAGING_CREDS_FILE, proxy_url)
      File.chmod(0600, STAGING_CREDS_FILE)
      puts "Credentials cached."
    end
  end
end
