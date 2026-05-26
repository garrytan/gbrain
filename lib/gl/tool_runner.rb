# Executes ChatTools by name, normalizes output, handles session logging.
#
# ─── Data Flow ─────────────────────────────────────────────────
#
#   ToolRunner.call("query_database", { sql: "SELECT 1" }, user: admin)
#     │
#     ├── Find: REGISTRY.find { |t| t.name == "query_database" }
#     ├── Instantiate: ChatTools::QueryDatabaseTool.new(user: admin)
#     ├── Execute: tool.call({ "sql" => "SELECT 1" })
#     ├── Normalize: String → pass, Array[Hash] → extract text, "Error:" → stderr
#     ├── Session log: append JSONL to tmp/gl_sessions/<id>.jsonl
#     └── Return: normalized string
#
module Gl
  class ToolRunner
    # Write tools excluded by default — opt-in with --allow-writes
    WRITE_TOOLS = %w[
      set_address set_user_name set_user_district
      update_user_profile save_memory
      ingest_url
      propose_change_set propose_change_set_from_instruction
      apply_change_set revert_change_set
    ].freeze

    # Workflow-internal tools excluded entirely (consumed by higher-level services)
    EXCLUDED_TOOLS = %w[write_reply score_applicant fetch_url].freeze

    def initialize(user:, allow_writes: false, session_id: nil)
      @user = user
      @allow_writes = allow_writes
      @session_id = session_id
    end

    def tool_classes
      @tool_classes ||= build_registry
    end

    def find_tool(name)
      tool_classes.find { |t| t.name == name } || find_by_shortcut(name)
    end

    def call(tool_name, input)
      tool_class = find_tool(tool_name)
      unless tool_class
        shortcut = Gl::Cli::SHORTCUTS[tool_name]
        hint = shortcut ? " Hint: '#{tool_name}' is a shortcut for '#{shortcut[:tool]}'." : ""
        $stderr.puts "Unknown tool: #{tool_name}.#{hint} Run 'bin/gl help' to list available tools."
        return nil
      end

      resolved_name = tool_class.name
      if !@allow_writes && WRITE_TOOLS.include?(resolved_name)
        $stderr.puts "Write tools disabled by default. Use --allow-writes to enable."
        return nil
      end

      start = Process.clock_gettime(Process::CLOCK_MONOTONIC)
      result = if post_writer_tool?(tool_class)
        call_post_writer_tool(tool_class, input)
      else
        tool_class.new(user: @user).call(input)
      end
      duration_ms = ((Process.clock_gettime(Process::CLOCK_MONOTONIC) - start) * 1000).round

      normalized = normalize_result(result)
      log_session(tool_name, input, duration_ms, normalized)
      normalized
    rescue => e
      $stderr.puts "Tool error (#{e.class}): #{e.message}"
      Rails.logger.error("[GL_CLI] tool=#{tool_name} error=#{e.class}: #{e.message}")
      nil
    end

    def tool_definitions
      tool_classes.map do |tc|
        defn = tc.to_tool_definition
        defn[:examples] = tc.examples if tc.respond_to?(:examples)

        # Inject post_id for PostWriterTools (same as MCP adapter)
        if post_writer_tool?(tc)
          schema = defn[:input_schema].deep_dup
          schema[:properties] ||= {}
          schema[:properties][:post_id] = { type: "integer", description: "The post ID to operate on" }
          schema[:required] = (schema[:required] || []) + ["post_id"]
          defn[:input_schema] = schema
        end

        defn
      end
    end

    # Handles three return types from ChatTools:
    # 1. String (most common) — pass through
    # 2. Array[Hash] — CitableResult document blocks, extract text content
    # 3. Anything else — stringify
    def normalize_result(result)
      case result
      when Array
        result.map do |block|
          if block.is_a?(Hash)
            # CitableResult document blocks have source.data or text field
            block[:text] || block["text"] ||
              block.dig(:source, :data) || block.dig("source", "data") ||
              block.to_s
          else
            block.to_s
          end
        end.join("\n\n")
      when String then result
      else result.to_s
      end
    end

    private

    def find_by_shortcut(name)
      mapping = Gl::Cli::SHORTCUTS[name]
      return nil unless mapping
      tool_classes.find { |t| t.name == mapping[:tool] }
    end

    def build_registry
      tools = []

      # Admin tools
      tools.concat([
        ChatTools::QueryDatabaseTool,
        ChatTools::ReadModelSchemaTool,
        ChatTools::LookupUserTool,
        ChatTools::AdminStatsTool,
        ChatTools::ExportCsvTool,
        ChatTools::ApplicationQueueTool,
        ChatTools::ElectionDiscoveryTool,
      ])

      # Public tools (always available)
      tools.concat([
        ChatTools::CandidateLookupTool,
        ChatTools::MeasureLookupTool,
        ChatTools::MyBallotTool,
        ChatTools::SetUserDistrictTool,
        ChatTools::SetAddressTool,
        ChatTools::SetNameTool,
        ChatTools::SearchKnowledgeTool,
        ChatTools::NewsExplorerTool,
        ChatTools::ElectionResultsTool,
        ChatTools::UpdateProfileTool,
        ChatTools::SaveMemoryTool,
        ChatTools::RecallMemoriesTool,
        ChatTools::OrganizationRecommendationsTool,
        ChatTools::GetProfileContextTool,
        ChatTools::ReadDocumentTool,
      ])

      # Conditionally available
      tools << ChatTools::WebSearchTool if defined?(WebSearchService) && WebSearchService.available?
      tools << ChatTools::NewsArticleTool if defined?(CaptainService) && CaptainService.available?
      if defined?(AppConstants) && AppConstants.fact_check&.dig(:enabled)
        tools << ChatTools::FactCheckTool
        tools << ChatTools::AnalyzeArticleTool
      end

      # New CLI tools (operations + media analysis + infrastructure)
      tools << ChatTools::SearchArticlesTool if defined?(ChatTools::SearchArticlesTool)
      tools << ChatTools::WriterProfileTool if defined?(ChatTools::WriterProfileTool)
      tools << ChatTools::OutletProfileTool if defined?(ChatTools::OutletProfileTool)
      tools << ChatTools::JobInspectorTool if defined?(ChatTools::JobInspectorTool)
      tools << ChatTools::CronStatusTool if defined?(ChatTools::CronStatusTool)
      tools << ChatTools::LogReaderTool if defined?(ChatTools::LogReaderTool)
      tools << ChatTools::DeploymentStatusTool if defined?(ChatTools::DeploymentStatusTool)
      tools << ChatTools::SessionLogTool if defined?(ChatTools::SessionLogTool)
      tools << ChatTools::ListInvestigationsTool if defined?(ChatTools::ListInvestigationsTool)
      tools << ChatTools::CorpusSearchTool if defined?(ChatTools::CorpusSearchTool)
      tools << ChatTools::IngestUrlTool if defined?(ChatTools::IngestUrlTool)
      tools << ChatTools::ReadArticleTool if defined?(ChatTools::ReadArticleTool)

      # MCP tools (post discovery + async polling)
      tools << ChatTools::FindPostTool if defined?(ChatTools::FindPostTool)
      tools << ChatTools::GetJobStatusTool if defined?(ChatTools::GetJobStatusTool)

      # ChangeSet edit bridge — generalized AI-proposes/operator-approves DB
      # edits. Auto-registers with MCP via McpToolAdapter.build_tools.
      tools << ChatTools::LookupTool if defined?(ChatTools::LookupTool)
      tools << ChatTools::DescribeTableTool if defined?(ChatTools::DescribeTableTool)
      tools << ChatTools::ProposeChangeSetTool if defined?(ChatTools::ProposeChangeSetTool)
      tools << ChatTools::ProposeChangeSetFromInstructionTool if defined?(ChatTools::ProposeChangeSetFromInstructionTool)
      tools << ChatTools::ApplyChangeSetTool if defined?(ChatTools::ApplyChangeSetTool)
      tools << ChatTools::RevertChangeSetTool if defined?(ChatTools::RevertChangeSetTool)
      tools << ChatTools::ListChangeSetsTool if defined?(ChatTools::ListChangeSetsTool)

      # PostWriterTools — require post_id in input, resolved at call time.
      # These are the same tools exposed via MCP; adding them here ensures
      # bin/gl and MCP have 1:1 parity.
      if defined?(ChatResponderService::POST_WRITER_TOOLS)
        ChatResponderService::POST_WRITER_TOOLS.each do |pwt|
          # Skip PostWriterTools that duplicate ChatTools already in the registry
          # (e.g., search_knowledge, search_web exist in both)
          next if tools.any? { |t| t.name == pwt.name }
          tools << pwt
        end
      end

      # Exclude workflow internals
      tools.reject { |t| EXCLUDED_TOOLS.include?(t.name) }
    end

    def post_writer_tool?(tool_class)
      defined?(PostWriterTools::BaseTool) && tool_class < PostWriterTools::BaseTool
    end

    def call_post_writer_tool(tool_class, input)
      input = input.transform_keys(&:to_s)
      post_id = input.delete("post_id")
      unless post_id
        return "Error: post_id is required for #{tool_class.name}. Pass {\"post_id\": 123, ...}."
      end

      post = Post.find(post_id)
      conversation = ChatConversation.find_or_create_by!(
        user: @user, context_type: "Post", context_id: post.id
      ) { |c| c.metadata = { "source" => "cli" } }

      tool_class.new(user: @user, post: post, conversation: conversation).call(input)
    end

    def log_session(tool_name, input, duration_ms, result)
      return unless @session_id

      dir = Rails.root.join("tmp", "gl_sessions")
      FileUtils.mkdir_p(dir)
      path = dir.join("#{@session_id}.jsonl")

      entry = {
        ts: Time.current.iso8601,
        tool: tool_name,
        input: input,
        duration_ms: duration_ms,
        result_length: result&.length || 0
      }

      File.open(path, "a") { |f| f.puts(entry.to_json) }
    rescue Errno::EACCES, Errno::ENOSPC => e
      $stderr.puts "Warning: session log write failed: #{e.message}"
    end
  end
end
