namespace :db do
  namespace :prod do
    GLOBAL_DIR = File.expand_path("~/.garryslist/prod_db")
    PID_FILE = File.join(GLOBAL_DIR, "proxy.pid")
    CREDS_FILE = File.join(GLOBAL_DIR, "credentials_url")
    PROXY_PORT = 16380
    CLUSTER_ID = "ey5qn0ydp7808zmw"

    desc "Start the production database proxy"
    task :start do
      if proxy_running?
        pid = find_proxy_pid
        puts "Proxy already running (PID: #{pid}), restarting..."
        stop_proxy!(pid)
      end

      # Ensure credentials are cached
      unless File.exist?(CREDS_FILE)
        puts "Fetching production database credentials..."
        fetch_credentials!
      end

      puts "Starting fly mpg proxy on port #{PROXY_PORT}..."

      # Ensure global state directory exists
      FileUtils.mkdir_p(GLOBAL_DIR)

      # Start proxy in background
      pid = spawn(
        "fly", "mpg", "proxy", CLUSTER_ID, "-p", PROXY_PORT.to_s,
        out: "/dev/null",
        err: "/dev/null"
      )
      Process.detach(pid)

      File.write(PID_FILE, pid.to_s)

      # Wait for proxy to be ready
      print "Waiting for proxy"
      proxy_ready = false
      10.times do
        sleep 0.5
        print "."
        if port_open?(PROXY_PORT)
          proxy_ready = true
          break
        end
      end

      if proxy_ready
        puts " ready!"
        puts ""
        puts "=" * 60
        puts "Production DB proxy running on localhost:#{PROXY_PORT}"
        puts "PID: #{pid}"
        puts ""
        puts "Usage:"
        puts "  PROD_DB=1 bin/rails runner \"puts User.count\""
        puts "  PROD_DB=1 bin/rails console"
        puts ""
        puts "Stop with: bin/rails db:prod:stop"
        puts "=" * 60
      end

      unless proxy_ready
        puts " failed!"
        puts "ERROR: Proxy did not start. Check 'fly auth whoami' and try again."
        File.delete(PID_FILE) if File.exist?(PID_FILE)
        exit 1
      end
    end

    desc "Stop the production database proxy"
    task :stop do
      pid = find_proxy_pid

      unless pid
        puts "No proxy running"
        File.delete(PID_FILE) if File.exist?(PID_FILE)
        next
      end

      stop_proxy!(pid)
    end

    desc "Check production database proxy status"
    task :status do
      if proxy_running?
        pid = find_proxy_pid
        pid_info = pid ? " (PID: #{pid}, port: #{PROXY_PORT})" : " (port: #{PROXY_PORT})"
        puts "Proxy RUNNING#{pid_info}"
        puts ""
        puts "Usage: PROD_DB=1 bin/rails runner \"...\""
      else
        puts "Proxy NOT RUNNING"
        puts ""
        puts "Start with: bin/rails db:prod:start"
      end
    end

    desc "Fetch and cache production database credentials"
    task :credentials do
      fetch_credentials!
      puts "Credentials cached to #{CREDS_FILE}"
    end

    desc "Clear cached production database credentials"
    task :clear_credentials do
      if File.exist?(CREDS_FILE)
        File.delete(CREDS_FILE)
        puts "Credentials cleared."
      else
        puts "No cached credentials."
      end
    end

    private

    def stop_proxy!(pid)
      puts "Stopping proxy (PID: #{pid})..."
      begin
        Process.kill("TERM", pid)
        sleep 0.5
        Process.kill("KILL", pid) if process_running?(pid)
      rescue Errno::ESRCH
        # Process already gone
      end
      File.delete(PID_FILE) if File.exist?(PID_FILE)

      # Also kill anything still holding the port (stale PID file may have missed the real process)
      port_pid = `lsof -ti:#{PROXY_PORT} 2>/dev/null`.strip
      unless port_pid.empty?
        port_pid.lines.each do |line|
          real_pid = line.strip.to_i
          next if real_pid == pid # already tried this one
          puts "Killing leftover process on port #{PROXY_PORT} (PID: #{real_pid})..."
          begin
            Process.kill("TERM", real_pid)
            sleep 0.5
            Process.kill("KILL", real_pid) if process_running?(real_pid)
          rescue Errno::ESRCH
            # already gone
          end
        end
      end

      puts "Proxy stopped."
    end

    def proxy_running?
      port_open?(PROXY_PORT)
    end

    def find_proxy_pid
      if File.exist?(PID_FILE)
        pid = File.read(PID_FILE).strip.to_i
        return pid if process_running?(pid)
      end
      # PID file stale or missing — find real PID from port
      output = `lsof -ti:#{PROXY_PORT} 2>/dev/null`.strip
      output.empty? ? nil : output.lines.first.strip.to_i
    end

    def process_running?(pid)
      Process.kill(0, pid)
      true
    rescue Errno::ESRCH, Errno::EPERM
      false
    end

    def port_open?(port)
      require "socket"
      socket = TCPSocket.new("127.0.0.1", port)
      socket.close
      true
    rescue Errno::ECONNREFUSED, Errno::EHOSTUNREACH
      false
    end

    def fetch_credentials!
      puts "Running: fly ssh console -a garryslist -C 'printenv DATABASE_URL'"
      output = `fly ssh console -a garryslist -C 'printenv DATABASE_URL' 2>&1`

      # Find the database URL line (starts with postgres:// or postgis://)
      url = output.lines.find { |line| line.strip =~ /^postg(res|resql|is):\/\// }&.strip

      if url.nil? || url.empty?
        puts "ERROR: Could not fetch DATABASE_URL from production."
        puts "Output was: #{output}"
        puts "Make sure you're logged in: fly auth whoami"
        exit 1
      end

      # Parse the URL and replace host with localhost proxy
      # Also normalize postgis:// to postgres:// for the proxy connection
      normalized_url = url.sub(/^postg(resql|is):/, "postgres:")
      uri = URI.parse(normalized_url)
      proxy_url = "postgres://#{uri.user}:#{uri.password}@127.0.0.1:#{PROXY_PORT}#{uri.path}"

      FileUtils.mkdir_p(GLOBAL_DIR)
      File.write(CREDS_FILE, proxy_url)
      File.chmod(0600, CREDS_FILE)
      puts "Credentials cached."
    end
  end
end
