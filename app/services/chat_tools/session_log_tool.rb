module ChatTools
  class SessionLogTool < BaseTool
    def self.name
      "session_log"
    end

    def self.description
      "Read the investigation session log showing all tool calls made in the current or specified GL_SESSION. Shows timestamps, tools used, durations, and result sizes."
    end

    def self.input_schema
      {
        type: "object",
        properties: {
          session_id: { type: "string", description: "Session ID to read (default: current GL_SESSION env var)" }
        }
      }
    end

    def call(input)
      return "This tool is only available to admin users." unless user.admin? && user.blocked_at.nil?

      session_id = (input["session_id"] || input[:session_id] || ENV["GL_SESSION"]).to_s.strip
      return "No session ID provided. Set GL_SESSION or pass session_id." if session_id.blank?
      return "Invalid session ID." if session_id.match?(%r{[/\\]}) || session_id.include?("..") || session_id.length > 200

      path = Rails.root.join("tmp", "gl_sessions", "#{session_id}.jsonl")
      unless File.exist?(path)
        return "No session log found for '#{session_id}'."
      end

      lines = File.readlines(path).map { |l| JSON.parse(l) rescue nil }.compact

      if lines.empty?
        return "Session '#{session_id}' has no logged tool calls."
      end

      output = "## Session: #{session_id} (#{lines.length} calls)\n\n"
      output << "| # | Time | Tool | Duration | Result Size |\n"
      output << "| --- | --- | --- | --- | --- |\n"

      lines.each_with_index do |entry, i|
        ts = entry["ts"]&.split("T")&.last&.split(".")&.first || "-"
        output << "| #{i + 1} | #{ts} | #{entry['tool']} | #{entry['duration_ms']}ms | #{entry['result_length']} chars |\n"
      end

      total_ms = lines.sum { |e| e["duration_ms"].to_i }
      output << "\n**Total duration:** #{total_ms}ms across #{lines.length} calls\n"
      output
    end
  end
end
