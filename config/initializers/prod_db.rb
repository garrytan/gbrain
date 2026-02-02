# Production Database Proxy Support
#
# Usage: PROD_DB=1 bin/rails runner "puts User.count"
#
# This allows connecting to the production database through a local proxy.
# The proxy must be started first with: bin/rails db:prod:start

if ENV["PROD_DB"] == "1"
  CREDS_FILE = Rails.root.join("tmp/.prod_db_url")
  PID_FILE = Rails.root.join("tmp/pids/prod_db_proxy.pid")
  PROXY_PORT = 16380

  # Check if proxy is running
  proxy_running = begin
    require "socket"
    socket = TCPSocket.new("127.0.0.1", PROXY_PORT)
    socket.close
    true
  rescue Errno::ECONNREFUSED, Errno::EHOSTUNREACH
    false
  end

  unless proxy_running
    warn ""
    warn "=" * 60
    warn "ERROR: Production DB proxy is not running!"
    warn ""
    warn "Start it with: bin/rails db:prod:start"
    warn "=" * 60
    warn ""
    exit 1
  end

  unless File.exist?(CREDS_FILE)
    warn ""
    warn "=" * 60
    warn "ERROR: Production DB credentials not cached!"
    warn ""
    warn "Run: bin/rails db:prod:credentials"
    warn "=" * 60
    warn ""
    exit 1
  end

  # Load the proxy URL
  proxy_url = File.read(CREDS_FILE).strip

  # Override the database configuration
  Rails.application.configure do
    config.after_initialize do
      # Print warning banner
      if $stdout.tty?
        puts ""
        puts "\e[41m\e[37m" + " " * 60 + "\e[0m"
        puts "\e[41m\e[37m  ⚠️  CONNECTED TO PRODUCTION DATABASE                      \e[0m"
        puts "\e[41m\e[37m  Be careful! All queries run against live data.           \e[0m"
        puts "\e[41m\e[37m" + " " * 60 + "\e[0m"
        puts ""
      end

      # Establish connection to production via proxy
      ActiveRecord::Base.establish_connection(proxy_url)
    end
  end
end
