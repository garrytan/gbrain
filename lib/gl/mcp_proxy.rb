# frozen_string_literal: true

# Lightweight MCP stdio-to-HTTP proxy for Claude Code.
# No Rails, no bundler — just Ruby stdlib (net/http, json).
#
# ─── Protocol Flow ─────────────────────────────────────────
#
#   Claude Code (stdio)           This proxy              Rails MCP server
#   ──────────────────     ──────────────────────     ──────────────────────
#   JSON-RPC on stdin  →   Read line, POST to HTTP  →  /api/mcp endpoint
#   stdout ← JSON-RPC  ←  Parse HTTP response       ←  JSON-RPC response
#
# ─── Environment Detection ─────────────────────────────────
#
#   gl_env (from ~/.gstack/config.yaml):
#     unset/dev → localhost:$CONDUCTOR_PORT or $PORT or 3000
#     staging   → garryslist.dev (+ API key)
#     prod      → garryslist.org (+ API key)
#
#   All modes use Bearer token from ~/.garryslist/credentials/.
#   Run `bin/gl login dev` to set up dev credentials.

require "json"
require "net/http"
require "uri"

module Gl
  class McpProxy
    GSTACK_CONFIG = File.expand_path("~/.gstack/config.yaml")
    CREDENTIALS_DIR = File.expand_path("~/.garryslist/credentials")

    BASE_URLS = {
      "dev" => nil, # determined dynamically from port
      "staging" => "https://garryslist.dev",
      "prod" => "https://garryslist.org"
    }.freeze

    def initialize
      @env = read_gl_env
      @base_url = resolve_base_url
      @mcp_url = URI("#{@base_url}/api/mcp")
      @api_key = load_api_key
      @session_id = nil
    end

    def run
      $stderr.puts "[mcp-proxy] #{@env} → #{@base_url}"
      $stdout.sync = true
      $stdin.each_line do |line|
        line = line.strip
        next if line.empty?

        response = forward(line)
        $stdout.puts response if response
      end
    end

    private

    def forward(json_line)
      request = build_request(json_line)
      http = build_http

      response = http.request(request)

      # Track session from Mcp-Session header
      if response["mcp-session"]
        @session_id = response["mcp-session"]
      end

      case response
      when Net::HTTPOK, Net::HTTPAccepted
        body = response.body
        # Handle SSE responses (text/event-stream)
        if response["content-type"]&.include?("text/event-stream")
          extract_sse_data(body)
        else
          strip_null_annotations(body)
        end
      when Net::HTTPUnauthorized
        error_response("Authentication failed. Run: bin/gl login #{@env}")
      when Net::HTTPServiceUnavailable, Net::HTTPBadGateway
        error_response("MCP server not reachable at #{@base_url}. Start Rails: bin/rails s")
      else
        error_response("HTTP #{response.code}: #{response.message}")
      end
    rescue Errno::ECONNREFUSED
      error_response("Connection refused at #{@base_url}. Start Rails: bin/rails s")
    rescue Errno::ETIMEDOUT, Net::ReadTimeout
      error_response("Connection timed out to #{@base_url}")
    end

    def build_request(body)
      request = Net::HTTP::Post.new(@mcp_url.path)
      request["Content-Type"] = "application/json"
      request["Accept"] = "application/json, text/event-stream"
      request["Mcp-Session"] = @session_id if @session_id

      if @api_key
        request["Authorization"] = "Bearer #{@api_key}"
      end

      request.body = body
      request
    end

    def build_http
      http = Net::HTTP.new(@mcp_url.host, @mcp_url.port)
      http.use_ssl = @mcp_url.scheme == "https"
      http.open_timeout = 10
      http.read_timeout = 300 # tool calls can take minutes
      http
    end

    # Strip "annotations":null from MCP content items. The mcp-rb gem
    # serializes nil annotations as null instead of omitting them, which
    # breaks Claude Code's Zod schema validation. Server-side fix is in
    # config/initializers/mcp_content_serialization.rb but this ensures
    # the proxy works even if the server hasn't been restarted.
    def strip_null_annotations(body)
      body.gsub('"annotations":null,', "").gsub(',"annotations":null', "")
    end

    def extract_sse_data(body)
      # SSE format: "data: {...}\n\n"
      # Extract JSON-RPC messages from data: lines
      lines = body.split("\n").select { |l| l.start_with?("data: ") }
      lines.map { |l| l.sub("data: ", "") }.join("\n")
    end

    def error_response(message)
      # Return a JSON-RPC error that Claude Code will display
      JSON.generate({
        jsonrpc: "2.0",
        error: { code: -1, message: message }
      })
    end

    def resolve_base_url
      case @env
      when "staging", "prod"
        BASE_URLS[@env]
      else
        port = ENV["CONDUCTOR_PORT"] ||
               read_port_from_dotenv ||
               "3000"
        "http://localhost:#{port}"
      end
    end

    def read_port_from_dotenv
      dotenv = File.join(Dir.pwd, ".env")
      return nil unless File.exist?(dotenv)
      File.read(dotenv)[/^PORT=(\d+)/, 1]
    end

    def read_gl_env
      # MCP has its own target, separate from gl_env (which defaults to prod for CLI).
      # mcp_target defaults to dev — you're running Claude Code locally.
      if File.exist?(GSTACK_CONFIG)
        mcp_match = File.read(GSTACK_CONFIG)[/^mcp_target:\s*(.+)$/, 1]
        return mcp_match.strip if mcp_match && !mcp_match.strip.empty?
      end
      "dev"
    end

    def load_api_key
      # Check env var first (works for all environments)
      return ENV["GL_API_KEY"] if ENV["GL_API_KEY"]

      # Check saved credentials
      key_file = File.join(CREDENTIALS_DIR, "#{@env}.key")
      if File.exist?(key_file)
        File.read(key_file).strip
      else
        $stderr.puts "[mcp-proxy] Warning: no API key for #{@env}. Run: bin/gl login #{@env}"
        nil
      end
    end
  end
end
