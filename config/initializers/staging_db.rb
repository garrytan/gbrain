# Staging Database Proxy Support
#
# Usage: STAGING_DB=1 bin/rails runner "puts User.count"
#
# This allows connecting to the staging database through a local proxy.
# The proxy must be started first with: bin/rails db:staging:start

if ENV["STAGING_DB"] == "1"
  STAGING_CREDS_FILE = File.join(File.expand_path("~/.garryslist/staging_db"), "credentials_url")
  STAGING_PROXY_PORT = 16381

  # Check if proxy is running
  proxy_running = begin
    require "socket"
    socket = TCPSocket.new("127.0.0.1", STAGING_PROXY_PORT)
    socket.close
    true
  rescue Errno::ECONNREFUSED, Errno::EHOSTUNREACH
    false
  end

  unless proxy_running
    warn ""
    warn "=" * 60
    warn "ERROR: Staging DB proxy is not running!"
    warn ""
    warn "Start it with: bin/rails db:staging:start"
    warn "=" * 60
    warn ""
    exit 1
  end

  unless File.exist?(STAGING_CREDS_FILE)
    warn ""
    warn "=" * 60
    warn "ERROR: Staging DB credentials not cached!"
    warn ""
    warn "Run: bin/rails db:staging:credentials"
    warn "=" * 60
    warn ""
    exit 1
  end

  # Load the proxy URL
  proxy_url = File.read(STAGING_CREDS_FILE).strip

  # Override the database configuration
  Rails.application.configure do
    config.after_initialize do
      # Print warning banner
      if $stdout.tty?
        puts ""
        puts "\e[43m\e[30m" + " " * 60 + "\e[0m"
        puts "\e[43m\e[30m  ⚠️  CONNECTED TO STAGING DATABASE                         \e[0m"
        puts "\e[43m\e[30m  Queries run against staging data.                        \e[0m"
        puts "\e[43m\e[30m" + " " * 60 + "\e[0m"
        puts ""
      end

      # Establish connection to staging via proxy
      ActiveRecord::Base.establish_connection(proxy_url)
    end
  end
end
