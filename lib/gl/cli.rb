# CLI dispatcher for bin/gl — routes commands to ToolRunner or HttpClient.
#
# ─── Command Flow ──────────────────────────────────────────────
#
#   ARGV parsing
#     │
#     ├── "--tools-json"        → JSON array of tool definitions
#     ├── "help"                → Human-readable tool list
#     ├── "call <name> <json>"  → runner.call(name, parsed_json)
#     ├── "pipe"                → JSONL from stdin, Rails boots once
#     ├── "sql <query>"         → shortcut for query_database
#     ├── "user <query>"        → shortcut for lookup_user
#     ├── "schema <model>"      → shortcut for read_model_schema
#     ├── "stats <category>"    → shortcut for admin_stats
#     ├── "search <query>"      → shortcut for search_knowledge
#     ├── "fact-check <url>"    → shortcut for fact_check_article
#     ├── "login"               → authenticate for --prod-api mode
#     └── unknown               → help + exit 1
#
#   Runner selection:
#     --prod-api → HttpClient (no Rails, HTTP to prod via fly proxy)
#     default    → ToolRunner (Rails booted, local execution)
#
require "json"

module Gl
  class Cli
    SHORTCUTS = {
      "sql" => { tool: "query_database", key: "sql" },
      "user" => { tool: "lookup_user", key: "query" },
      "schema" => { tool: "read_model_schema", key: "model" },
      "stats" => { tool: "admin_stats", key: "category" },
      "search" => { tool: "search_knowledge", key: "query" },
      "fact-check" => { tool: "fact_check_article", key: "url" },
    }.freeze

    TARGETS = %w[dev staging prod].freeze
    CREDENTIALS_DIR = File.expand_path("~/.garryslist/credentials")

    def initialize(argv, http_mode: false, target: nil)
      @argv = argv.dup
      @http_mode = http_mode
      @target = target || "prod"
      @allow_writes = @argv.delete("--allow-writes")
      @json_output = @argv.delete("--json")
      @tools_json = @argv.delete("--tools-json")
    end

    def run
      if @tools_json
        return print_tools_json
      end

      command = @argv.shift
      case command
      when "call"
        run_call
      when "pipe"
        run_pipe
      when "login"
        run_login
      when "logout"
        run_logout
      when "env"
        run_env
      when "mcp"
        run_mcp
      when "help", nil, "-h", "--help"
        print_help
      else
        shortcut = SHORTCUTS[command]
        if shortcut
          run_shortcut(shortcut, @argv.join(" "))
        else
          $stderr.puts "Unknown command: #{command}"
          print_help
          exit 1
        end
      end
    end

    private

    def runner
      @runner ||= if @http_mode
        require_relative "http_client"
        Gl::HttpClient.new(
          api_key: resolve_api_key,
          allow_writes: !!@allow_writes,
          session_id: ENV["GL_SESSION"],
          base_url: target_url
        )
      else
        require_relative "tool_runner"
        Gl::ToolRunner.new(
          user: resolve_admin_user,
          allow_writes: !!@allow_writes,
          session_id: ENV["GL_SESSION"]
        )
      end
    end

    def target_url
      require_relative "http_client"
      Gl::HttpClient::TARGETS.fetch(@target).call
    end

    def resolve_api_key
      key = ENV["GL_API_KEY"]
      return key if key && !key.empty?

      # Per-environment key: ~/.garryslist/credentials/{target}.key
      env_key_file = File.join(CREDENTIALS_DIR, "#{@target}.key")
      if File.exist?(env_key_file)
        key = File.read(env_key_file).strip
        return key unless key.empty?
      end

      # Legacy fallback: ~/.garryslist/api_key (for backward compat)
      legacy_file = File.expand_path("~/.garryslist/api_key")
      if File.exist?(legacy_file)
        key = File.read(legacy_file).strip
        return key unless key.empty?
      end

      $stderr.puts "Not authenticated for #{@target}. Run: bin/gl login #{@target}"
      exit 1
    end

    FLY_APPS = { "staging" => "garryslist-staging", "prod" => "garryslist" }.freeze

    def run_login
      require_relative "http_client"
      require "net/http"
      require "uri"

      # Parse target: `login dev <key>`, `login staging`, `login <key>` (defaults to prod)
      first_arg = @argv.shift
      if TARGETS.include?(first_arg)
        login_target = first_arg
        key = @argv.shift
      else
        login_target = @target
        key = first_arg
      end

      # Auto-retrieve key if not provided
      key ||= auto_retrieve_key(login_target)

      # Manual fallback
      unless key
        $stderr.puts "Could not auto-retrieve key. Paste it manually."
        $stderr.print "API key: "
        key = $stdin.gets&.strip
      end

      if key.nil? || key.empty?
        $stderr.puts "No key provided."
        exit 1
      end

      base_url = ENV["GL_API_URL"] || Gl::HttpClient::TARGETS.fetch(login_target).call
      $stderr.puts "Validating against #{base_url} (#{login_target})..."

      client = Gl::HttpClient.new(api_key: key, base_url: base_url)
      valid, detail = client.validate_key

      unless valid
        $stderr.puts "Authentication failed: #{detail}"
        exit 1
      end

      require "fileutils"
      FileUtils.mkdir_p(CREDENTIALS_DIR, mode: 0o700)
      key_path = File.join(CREDENTIALS_DIR, "#{login_target}.key")
      File.open(key_path, "w", 0o600) { |f| f.write(key + "\n") }

      puts "Authenticated (#{login_target}). #{detail} tools available. Key saved to #{key_path}"
    end

    def run_logout
      logout_target = @argv.shift
      unless logout_target && TARGETS.include?(logout_target)
        $stderr.puts "Usage: bin/gl logout <dev|staging|prod>"
        exit 1
      end

      key_path = File.join(CREDENTIALS_DIR, "#{logout_target}.key")
      if File.exist?(key_path)
        File.delete(key_path)
        puts "Logged out of #{logout_target}. Removed #{key_path}"
      else
        puts "Not logged into #{logout_target}."
      end
    end

    GSTACK_CONFIG = File.expand_path("~/.gstack/config.yaml")

    def run_mcp
      subcommand = @argv.shift
      case subcommand
      when "setup"
        run_mcp_setup
      when "proxy"
        require_relative "mcp_proxy"
        Gl::McpProxy.new.run
      when "target"
        run_mcp_target
      else
        puts "Usage: bin/gl mcp <setup|proxy|target>"
        puts "\nSubcommands:"
        puts "  setup <platform>    Generate MCP config for a platform"
        puts "  proxy               Run stdio-to-HTTP MCP proxy (used by .mcp.json)"
        puts "  target [dev|staging|prod]  Show or set MCP target environment (default: dev)"
      end
    end

    def run_mcp_setup
      platform = @argv.shift
      env = read_gl_env

      base_urls = {
        "dev" => "http://localhost:#{ENV['CONDUCTOR_PORT'] || ENV['PORT'] || 3000}",
        "staging" => "https://garryslist.dev",
        "prod" => "https://garryslist.org"
      }
      base_url = base_urls[env] || base_urls["prod"]

      case platform
      when "claude-code"
        config = {
          "mcpServers" => {
            "garryslist" => {
              "type" => "streamable-http",
              "url" => "#{base_url}/api/mcp",
              "oauth" => {
                "authorizationUrl" => "#{base_url}/oauth/authorize",
                "tokenUrl" => "#{base_url}/oauth/token",
                "clientId" => "claude-code"
              }
            }
          }
        }
        path = File.join(Dir.pwd, ".mcp.json")
        File.write(path, JSON.pretty_generate(config) + "\n")
        puts "Wrote #{path}"
        puts "OAuth will prompt you to log in via browser on first use."
      when "claude-desktop"
        puts "Add this MCP server in Claude Desktop settings:\n\n"
        puts "  Server URL: #{base_url}/api/mcp"
        puts "  Auth URL:   #{base_url}/oauth/authorize"
        puts "  Token URL:  #{base_url}/oauth/token"
        puts "  Client ID:  claude-desktop"
        puts "\nYou'll be prompted to log in via browser on first connect."
      when "chatgpt"
        puts "Add this MCP server in ChatGPT settings (Settings > Connected apps > Add):\n\n"
        puts "  Server URL: #{base_url}/api/mcp"
        puts "  Auth URL:   #{base_url}/oauth/authorize"
        puts "  Token URL:  #{base_url}/oauth/token"
        puts "  Client ID:  chatgpt"
        puts "\nYou'll be prompted to log in via browser on first connect."
        puts "Note: Requires ChatGPT Plus or Team. MCP support may be in beta."
      else
        puts "Usage: bin/gl mcp setup <claude-code|claude-desktop|chatgpt>"
        puts "\nPlatforms:"
        puts "  claude-code     Write .mcp.json for Claude Code"
        puts "  claude-desktop  Print OAuth config for Claude Desktop settings"
        puts "  chatgpt         Print OAuth config for ChatGPT"
      end
    end

    def run_env
      new_env = @argv.shift
      if new_env.nil?
        current = read_gl_env
        puts "Current environment: #{current}"
        puts "Switch with: bin/gl env <dev|staging|prod>"
        return
      end

      unless TARGETS.include?(new_env)
        $stderr.puts "Unknown environment: #{new_env}. Must be one of: #{TARGETS.join(', ')}"
        exit 1
      end

      write_gl_env(new_env)
      puts "Switched to #{new_env}. All skills will now use --#{new_env}-api by default."
    end

    def self.current_env
      new.send(:read_gl_env)
    end

    def read_gl_env
      if File.exist?(GSTACK_CONFIG)
        match = File.read(GSTACK_CONFIG)[/^gl_env:\s*(.+)$/, 1]
        match&.strip || "prod"
      else
        "prod"
      end
    end

    def write_gl_env(env)
      write_gstack_config("gl_env", env)
    end

    def run_mcp_target
      new_target = @argv.shift
      if new_target.nil?
        current = read_mcp_target
        puts "Current MCP target: #{current}"
        puts "Switch with: bin/gl mcp target <dev|staging|prod>"
        return
      end

      unless TARGETS.include?(new_target)
        $stderr.puts "Unknown target: #{new_target}. Must be one of: #{TARGETS.join(', ')}"
        exit 1
      end

      write_gstack_config("mcp_target", new_target)
      puts "MCP target set to #{new_target}. Restart Claude Code to reconnect."
    end

    def read_mcp_target
      if File.exist?(GSTACK_CONFIG)
        match = File.read(GSTACK_CONFIG)[/^mcp_target:\s*(.+)$/, 1]
        match&.strip || "dev"
      else
        "dev"
      end
    end

    def write_gstack_config(key, value)
      if File.exist?(GSTACK_CONFIG) && File.read(GSTACK_CONFIG).include?("#{key}:")
        content = File.read(GSTACK_CONFIG).sub(/^#{key}:.*$/, "#{key}: #{value}")
        File.write(GSTACK_CONFIG, content)
      else
        FileUtils.mkdir_p(File.dirname(GSTACK_CONFIG))
        File.open(GSTACK_CONFIG, "a") { |f| f.puts "#{key}: #{value}" }
      end
    end

    def auto_retrieve_key(target)
      case target
      when "dev"
        retrieve_dev_key
      when "staging", "prod"
        retrieve_fly_key(target)
      end
    end

    # Dev: hit GET /dev/api_key on the local server (dev-only endpoint)
    def retrieve_dev_key
      base_url = ENV["GL_API_URL"] || Gl::HttpClient::TARGETS["dev"].call
      uri = URI("#{base_url}/dev/api_key")
      $stderr.puts "Retrieving API key from #{base_url}..."
      response = Net::HTTP.get_response(uri)
      if response.code == "200" && !response.body.strip.empty?
        response.body.strip
      else
        $stderr.puts "Dev server returned no key. Is it running? Is api.tools_key set in credentials?"
        nil
      end
    rescue Errno::ECONNREFUSED
      $stderr.puts "Dev server not running at #{base_url}."
      nil
    rescue => e
      $stderr.puts "Could not reach dev server: #{e.message}"
      nil
    end

    # Staging/Prod: retrieve key via fly ssh
    def retrieve_fly_key(target)
      app = FLY_APPS[target]
      unless app
        $stderr.puts "Unknown fly app for target: #{target}"
        return nil
      end

      fly_path = `which fly 2>/dev/null`.strip
      if fly_path.empty?
        $stderr.puts "fly CLI not found. Install: https://fly.io/docs/flyctl/install/"
        return nil
      end

      $stderr.puts "Retrieving API key from #{app} via fly ssh..."
      output = `fly ssh console --app #{app} -C "bin/rails runner 'puts Rails.application.credentials.dig(:api, :tools_key)'" 2>/dev/null`
      # Key is on the last non-empty line (Rails boot noise may precede it)
      key = output.strip.lines.map(&:strip).reject(&:empty?).last
      if key && key.length >= 10 && !key.include?(" ")
        key
      else
        $stderr.puts "Could not retrieve key via fly ssh. Make sure you're authenticated with `fly auth login`."
        nil
      end
    rescue => e
      $stderr.puts "fly ssh failed: #{e.message}"
      nil
    end

    def resolve_admin_user
      if ENV["GL_ADMIN_EMAIL"].present?
        User.find_by!(email_address: ENV["GL_ADMIN_EMAIL"])
      else
        User.where(admin: true).order(:id).first!
      end
    rescue ActiveRecord::RecordNotFound
      $stderr.puts "No admin user found. Set GL_ADMIN_EMAIL or ensure an admin exists in the database."
      exit 1
    end

    def run_call
      tool_name = @argv.shift
      unless tool_name
        $stderr.puts "Usage: bin/gl call <tool_name> '<json_input>'"
        exit 1
      end

      input = parse_input(@argv.join(" "))
      execute_and_output(tool_name, input)
    end

    def run_shortcut(shortcut, value)
      if value.nil? || value.empty?
        $stderr.puts "Usage: bin/gl #{shortcut[:tool].tr('_', '-')} <value>"
        exit 1
      end
      execute_and_output(shortcut[:tool], { shortcut[:key] => value })
    end

    def run_pipe
      $stdin.each_line do |line|
        Thread.current[:chat_citation_map] = nil if defined?(Thread.current[:chat_citation_map])
        parsed = JSON.parse(line.strip)
        tool = parsed["tool"] || parsed[:tool]
        input = parsed["input"] || parsed[:input] || {}
        execute_and_output(tool, input, pipe_mode: true)
      rescue JSON::ParserError => e
        $stderr.puts "Skipping invalid JSON: #{e.message}"
      end
    end

    def execute_and_output(tool_name, input, pipe_mode: false)
      start = Process.clock_gettime(Process::CLOCK_MONOTONIC)
      result = runner.call(tool_name, input)

      if result.nil?
        exit 1 unless pipe_mode
        return
      end

      if result.start_with?("Error:")
        $stderr.puts result
        exit 1 unless pipe_mode
        return
      end

      if @json_output
        duration_ms = ((Process.clock_gettime(Process::CLOCK_MONOTONIC) - start) * 1000).round
        puts JSON.generate({ tool: tool_name, result: result, duration_ms: duration_ms })
      else
        puts result
      end
    end

    def parse_input(raw)
      return {} if raw.nil? || raw.empty?
      JSON.parse(raw)
    rescue JSON::ParserError => e
      $stderr.puts "Invalid JSON input: #{e.message}"
      exit 1
    end

    def print_tools_json
      puts JSON.pretty_generate(runner.tool_definitions)
    end

    def print_help
      puts "Garry's List CLI — admin investigation tools"
      puts ""
      puts "Usage:"
      puts "  bin/gl call <tool> '<json>'     Call any tool by name"
      puts "  bin/gl login [key]              Authenticate for --prod-api mode"
      puts "  bin/gl --tools-json             Tool definitions as JSON"
      puts "  bin/gl pipe                     JSONL pipe mode (stdin)"
      puts "  bin/gl help                     This help text"
      puts ""
      puts "Shortcuts:"
      SHORTCUTS.each do |cmd, info|
        puts "  bin/gl #{cmd} <value>#{' ' * (20 - cmd.length)}→ #{info[:tool]}"
      end
      puts ""
      puts "Flags:"
      puts "  --prod                          Connect to production DB (requires proxy running)"
      puts "  --dev-api                       HTTP mode → local dev server (localhost:#{ENV['CONDUCTOR_PORT'] || ENV['PORT'] || '3000'})"
      puts "  --staging-api                   HTTP mode → staging (garryslist.dev)"
      puts "  --prod-api                      HTTP mode → production (garryslist.org)"
      puts "  --allow-writes                  Enable write tools (disabled by default)"
      puts "  --json                          Wrap output in JSON with timing"
      puts ""
      puts "Authentication:"
      puts "  bin/gl login dev [key]           Save API key for dev"
      puts "  bin/gl login staging [key]       Save API key for staging"
      puts "  bin/gl login prod [key]          Save API key for production"
      puts "  bin/gl logout <dev|staging|prod> Remove saved API key"
      puts "  bin/gl env                       Show current environment"
      puts "  bin/gl env <dev|staging|prod>    Switch default environment"
      puts ""
      puts "Environment:"
      puts "  GL_ADMIN_EMAIL                  Admin user email (default: first admin)"
      puts "  GL_SESSION=<id>                 Enable session logging to tmp/gl_sessions/"
      puts "  GL_API_KEY                      API key (overrides saved keys)"
      puts "  GL_API_URL                      API base URL (overrides target default)"
      puts ""
      puts "Available tools (#{runner.tool_classes.length}):"
      runner.tool_classes.sort_by(&:name).each do |tc|
        write_marker = write_tool?(tc) ? " [WRITE]" : ""
        puts "  #{tc.name}#{write_marker}"
        desc = tc.description
        desc = desc.truncate(100) if desc.respond_to?(:truncate)
        desc = desc[0, 100] unless desc.respond_to?(:truncate)
        puts "    #{desc}"
      end
    end

    # Duck-typed write marker: ToolStub has .write?, tool classes use WRITE_TOOLS constant
    def write_tool?(tc)
      if tc.respond_to?(:write?)
        tc.write?
      elsif defined?(Gl::ToolRunner::WRITE_TOOLS)
        Gl::ToolRunner::WRITE_TOOLS.include?(tc.name)
      else
        false
      end
    end
  end
end
