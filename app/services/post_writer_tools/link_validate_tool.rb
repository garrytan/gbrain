# Validates source URL reachability for the source audit pass.
# Wraps LinkValidatorService to expose parallel HEAD checks as an MCP tool.
#
# Input: { "urls": ["https://...", ...] }
# Output: Per-URL reachability status (reachable, status code, error if any)
#
module PostWriterTools
  class LinkValidateTool < BaseTool
    def self.name = "link_validate"

    def self.description
      "Validate whether source URLs are still reachable. " \
      "Runs parallel HEAD requests with timeout handling. " \
      "Use during source audit to check if cited sources are still live."
    end

    def self.input_schema
      {
        type: "object",
        properties: {
          urls: {
            type: "array",
            items: { type: "string" },
            description: "List of URLs to validate (max 20)"
          }
        },
        required: ["urls"]
      }
    end

    def call(input)
      urls = Array(input["urls"]).compact.uniq
      return "No URLs provided." if urls.empty?

      urls = urls.first(20) if urls.length > 20

      results = LinkValidatorService.validate(urls)

      lines = results.map do |url, result|
        status = if result[:reachable]
          "LIVE (#{result[:status]})"
        elsif result[:status] == 403
          "BLOCKED (403 — may be paywall or bot protection)"
        elsif result[:error] == "timeout"
          "TIMEOUT"
        elsif result[:error]
          "UNREACHABLE (#{result[:error]})"
        else
          "DEAD (#{result[:status]})"
        end

        "- #{url} → #{status}"
      end

      summary = results.values
      live = summary.count { |r| r[:reachable] }
      blocked = summary.count { |r| r[:status] == 403 }
      dead = summary.count { |r| !r[:reachable] && r[:status] != 403 }

      <<~RESULT
        **Source Liveness Check** (#{urls.length} URLs)
        Live: #{live} | Blocked/Paywall: #{blocked} | Unreachable: #{dead}

        #{lines.join("\n")}
      RESULT
    end
  end
end
