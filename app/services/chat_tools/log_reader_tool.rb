module ChatTools
  class LogReaderTool < BaseTool
    NAMED_LOGS = {
      "development" => "log/development.log",
      "production" => "log/production.log",
      "test" => "log/test.log",
    }.freeze

    def self.name
      "read_logs"
    end

    def self.description
      "Read application log files with optional pattern filtering. Restricted to the log/ directory for security."
    end

    def self.input_schema
      {
        type: "object",
        properties: {
          log_file: { type: "string", description: "Named log (development, production, test) or path relative to log/ (e.g., 'evals/20260327-test.txt')" },
          pattern: { type: "string", description: "Grep-style pattern to filter lines" },
          lines: { type: "integer", description: "Number of lines to read from the end (default: 50, max: 500)" }
        }
      }
    end

    def call(input)
      return "This tool is only available to admin users." unless user.admin? && user.blocked_at.nil?

      log_name = (input["log_file"] || input[:log_file] || "development").to_s.strip
      pattern = (input["pattern"] || input[:pattern]).to_s.strip.presence
      lines = (input["lines"] || input[:lines] || 50).to_i.clamp(1, 500)

      path = resolve_path(log_name)
      return path if path.is_a?(String) && path.start_with?("Error:")

      unless File.exist?(path)
        return "Log file not found: #{log_name}"
      end

      read_log(path, pattern, lines)
    rescue => e
      Rails.logger.error("[LOG_READER] error=#{e.class}: #{e.message}")
      "Error reading log: #{e.message}"
    end

    private

    def resolve_path(log_name)
      # Named logs
      if NAMED_LOGS.key?(log_name)
        return Rails.root.join(NAMED_LOGS[log_name]).to_s
      end

      # Relative path within log/
      full_path = File.expand_path(log_name, Rails.root.join("log"))
      log_dir = Rails.root.join("log").to_s

      unless full_path.start_with?("#{log_dir}/")
        return "Error: Access denied — path must be within the log/ directory."
      end

      full_path
    end

    def read_log(path, pattern, lines)
      # Read last N lines efficiently
      all_lines = File.readlines(path).last(lines * 3) # Read extra to filter

      if pattern
        compiled = begin
          Regexp.new(pattern, Regexp::IGNORECASE)
        rescue RegexpError
          nil
        end
        filtered = if compiled
          all_lines.select { |line| line.match?(compiled) }
        else
          all_lines.select { |line| line.include?(pattern) }
        end
        filtered = filtered.last(lines)
      else
        filtered = all_lines.last(lines)
      end

      if filtered.empty?
        return "No matching lines found#{pattern ? " for pattern '#{pattern}'" : ""}."
      end

      "## Log: #{File.basename(path)}#{pattern ? " (filtered: #{pattern})" : ""}\n\n```\n#{filtered.join}```"
    end
  end
end
