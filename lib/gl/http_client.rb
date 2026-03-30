require "net/http"
require "json"
require "uri"

module Gl
  class HttpClient
    ToolStub = Struct.new(:name, :description, :write?, keyword_init: true)

    TIMEOUT = 120 # seconds — some tools take 30-60s

    TARGETS = {
      "dev" => -> { "http://localhost:#{ENV['CONDUCTOR_PORT'] || ENV['PORT'] || '3000'}" },
      "staging" => -> { "https://garryslist-staging.fly.dev" },
      "prod" => -> { "https://garryslist.org" },
    }.freeze

    def initialize(api_key:, allow_writes: false, session_id: nil, base_url: nil)
      @api_key = api_key
      @allow_writes = allow_writes
      @session_id = session_id
      @base_url = ENV["GL_API_URL"] || base_url || TARGETS["prod"].call
    end

    def call(tool_name, input)
      body = { tool: tool_name, input: input, allow_writes: @allow_writes }
      body[:session_id] = @session_id if @session_id

      response = post("/api/tools/call", body)
      parsed = JSON.parse(response.body)

      if parsed["status"] == "ok"
        parsed["result"]
      else
        $stderr.puts "API error: #{parsed['message']}"
        nil
      end
    rescue JSON::ParserError
      $stderr.puts "Server returned non-JSON response (#{response&.code}). The server may be down or returning an error page."
      nil
    rescue Net::OpenTimeout
      $stderr.puts "Connection timed out connecting to #{@base_url}."
      nil
    rescue Net::ReadTimeout
      $stderr.puts "Request timed out after #{TIMEOUT}s. The tool may still be running on the server."
      nil
    rescue Errno::ECONNREFUSED
      $stderr.puts "Connection refused at #{@base_url}. Is the server running?"
      nil
    rescue OpenSSL::SSL::SSLError => e
      $stderr.puts "SSL error: #{e.message}"
      nil
    end

    # Validate the API key by hitting GET /api/tools.
    # Returns [true, tool_count] on success, [false, error_message] on failure.
    def validate_key
      response = get("/api/tools")
      case response.code.to_i
      when 200
        tools = JSON.parse(response.body)
        [true, tools.length]
      when 401
        [false, "Invalid API key"]
      else
        [false, "Unexpected response (HTTP #{response.code})"]
      end
    rescue Errno::ECONNREFUSED
      [false, "Connection refused at #{@base_url}. Is the server running?"]
    rescue Net::OpenTimeout, Net::ReadTimeout
      [false, "Connection timed out"]
    rescue => e
      [false, e.message]
    end

    def tool_definitions
      response = get("/api/tools")
      return [] unless response.code.to_i == 200
      JSON.parse(response.body)
    rescue => e
      $stderr.puts "Failed to fetch tool definitions: #{e.message}"
      []
    end

    def tool_classes
      tool_definitions.map do |d|
        ToolStub.new(
          name: d["name"],
          description: d["description"],
          write?: d["write"] == true
        )
      end
    end

    private

    def get(path)
      uri = URI.join(@base_url, path)
      req = Net::HTTP::Get.new(uri)
      req["Authorization"] = "Bearer #{@api_key}"
      req["Accept"] = "application/json"
      execute(uri, req)
    end

    def post(path, body)
      uri = URI.join(@base_url, path)
      req = Net::HTTP::Post.new(uri)
      req["Authorization"] = "Bearer #{@api_key}"
      req["Content-Type"] = "application/json"
      req["Accept"] = "application/json"
      req.body = JSON.generate(body)
      execute(uri, req)
    end

    def execute(uri, req)
      http = Net::HTTP.new(uri.host, uri.port)
      http.use_ssl = uri.scheme == "https"
      http.open_timeout = 10
      http.read_timeout = TIMEOUT
      http.request(req)
    end
  end
end
