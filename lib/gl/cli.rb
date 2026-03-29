# CLI dispatcher for bin/gl — routes commands to ToolRunner.
#
# ─── Command Flow ──────────────────────────────────────────────
#
#   ARGV parsing
#     │
#     ├── "--tools-json"        → JSON array of tool definitions
#     ├── "help"                → Human-readable tool list
#     ├── "call <name> <json>"  → ToolRunner.call(name, parsed_json)
#     ├── "pipe"                → JSONL from stdin, Rails boots once
#     ├── "sql <query>"         → shortcut for query_database
#     ├── "user <query>"        → shortcut for lookup_user
#     ├── "schema <model>"      → shortcut for read_model_schema
#     ├── "stats <category>"    → shortcut for admin_stats
#     ├── "search <query>"      → shortcut for search_knowledge
#     ├── "fact-check <url>"    → shortcut for fact_check_article
#     └── unknown               → help + exit 1
#
require "json"
require_relative "tool_runner"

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

    def initialize(argv)
      @argv = argv.dup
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
      @runner ||= Gl::ToolRunner.new(
        user: resolve_admin_user,
        allow_writes: !!@allow_writes,
        session_id: ENV["GL_SESSION"]
      )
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
      if value.blank?
        $stderr.puts "Usage: bin/gl #{shortcut[:tool].tr('_', '-')} <value>"
        exit 1
      end
      execute_and_output(shortcut[:tool], { shortcut[:key] => value })
    end

    def run_pipe
      $stdin.each_line do |line|
        Thread.current[:chat_citation_map] = nil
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
      return {} if raw.blank?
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
      puts "  --allow-writes                  Enable write tools (disabled by default)"
      puts "  --json                          Wrap output in JSON with timing"
      puts ""
      puts "Environment:"
      puts "  GL_ADMIN_EMAIL                  Admin user email (default: first admin)"
      puts "  GL_SESSION=<id>                 Enable session logging to tmp/gl_sessions/"
      puts ""
      puts "Available tools (#{runner.tool_classes.length}):"
      runner.tool_classes.sort_by(&:name).each do |tc|
        write_marker = Gl::ToolRunner::WRITE_TOOLS.include?(tc.name) ? " [WRITE]" : ""
        puts "  #{tc.name}#{write_marker}"
        puts "    #{tc.description.truncate(100)}"
      end
    end
  end
end
