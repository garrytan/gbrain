# frozen_string_literal: true

# Adapts existing ChatTools and PostWriterTools to MCP::Tool format.
# Tool schemas are registered statically. Tool execution resolves user and scopes
# at call time from the server_context (set per-request by McpController).
#
# ─── Scope Enforcement ────────────────────────────────────
#
#   PostWriterTools are split into read-only and write categories.
#   Read-only tools (view_draft, view_outline, etc.) work with any scope.
#   Write tools (create_edit_plan, workshop_image, etc.) require "write" scope.
#   Scope check happens BEFORE find_or_create_by! to avoid implicit DB writes.
#

module Gl
  class McpToolAdapter
    # PostWriterTools that only read data — no write scope required
    READ_ONLY_POST_WRITER_TOOLS = %w[
      view_draft view_outline view_research compare_versions
      search_evidence link_validate get_job_status
      search_knowledge search_web search_garry_takes
      review_fact_check_item review_image_options
      set_voice_context
    ].freeze

    # Build MCP::Tool classes from existing tool definitions.
    # Returns an array of MCP::Tool subclasses ready for MCP::Server.
    def self.build_tools
      all_tools = chat_tools + post_writer_tools
      # Deduplicate by name — PostWriterTools with post_id take precedence over
      # ChatTools with the same name (e.g., search_knowledge, search_web)
      seen = {}
      all_tools.each { |t| seen[t.name_value] = t }
      seen.values
    end

    # MCP write-tool exposure is an ALLOWLIST — fail closed (Brad review).
    #
    # A write tool (one listed in Gl::ToolRunner::WRITE_TOOLS) reaches the
    # MCP surface ONLY if it is named here. A new write `ChatTool` is
    # therefore unreachable by the AI until someone deliberately adds it —
    # the safe failure. The old denylist had the opposite, dangerous shape:
    # a forgotten entry meant a new write tool auto-exposed.
    #
    # In particular this is what keeps `apply_change_set` / `revert_change_set`
    # / raw `propose_change_set` off the brain's surface: they are write
    # tools and are simply absent here. The brain may only propose via
    # `propose_change_set_from_instruction`; apply/revert happen exclusively
    # through the operator's Confirm path → Api::ChangeSetsController.
    #
    # Read-only tools auto-expose — they cannot mutate state, so there is
    # no fail-open risk in defaulting them on.
    MCP_EXPOSED_WRITE_TOOLS = %w[
      propose_change_set_from_instruction
      ingest_url
      set_address set_user_name set_user_district
      update_user_profile save_memory
    ].freeze

    def self.chat_tools
      runner = Gl::ToolRunner.new(user: nil, allow_writes: false)
      write_tools = Gl::ToolRunner::WRITE_TOOLS
      runner.tool_definitions
            .reject do |defn|
              write_tools.include?(defn[:name]) &&
                !MCP_EXPOSED_WRITE_TOOLS.include?(defn[:name])
            end
            .map { |defn| build_mcp_tool(defn, type: :chat) }
    end

    def self.post_writer_tools
      ChatResponderService::POST_WRITER_TOOLS.map do |tool_class|
        defn = tool_class.to_tool_definition
        # Inject post_id into schema for MCP (tools need explicit post context)
        schema = sanitize_schema(defn[:input_schema])
        schema["properties"] ||= {}
        schema["properties"]["post_id"] = { "type" => "integer", "description" => "The post ID to operate on" }
        schema["required"] = (schema["required"] || []) + ["post_id"]

        build_mcp_tool(
          { name: defn[:name], description: defn[:description], input_schema: schema },
          type: :post_writer,
          tool_class: tool_class
        )
      end
    end

    private

    # MCP gem validates JSON Schema strictly — empty required arrays and missing
    # type fields cause validation errors. Clean up schemas from existing tools.
    def self.sanitize_schema(schema)
      # Stringify keys first — tool schemas may use symbol or string keys
      s = schema.deep_dup.deep_stringify_keys
      # Remove empty required arrays (JSON Schema draft-04 requires minItems: 1)
      s.delete("required") if s["required"].is_a?(Array) && s["required"].empty?
      # Ensure type is present
      s["type"] ||= "object"
      s["properties"] ||= {}
      s
    end

    def self.resolve_context(server_context)
      ctx = if server_context&.respond_to?(:dig)
        server_context
      elsif server_context&.respond_to?(:context)
        server_context.context
      end
      user = ctx&.dig(:user)
      scopes = ctx&.dig(:scopes) || []
      raise "No authenticated user" unless user
      [user, scopes]
    end

    def self.build_mcp_tool(defn, type:, tool_class: nil)
      tool_name = defn[:name]
      tool_description = defn[:description]
      tool_schema = sanitize_schema(defn[:input_schema])

      MCP::Tool.define(
        name: tool_name,
        description: tool_description,
        input_schema: tool_schema
      ) do |server_context: nil, **args|
        user, scopes = Gl::McpToolAdapter.resolve_context(server_context)

        # Convert symbol keys to string keys for tool compatibility
        string_args = args.transform_keys(&:to_s)

        result = if type == :post_writer
          execute_post_writer_tool(tool_class, string_args, user, scopes)
        else
          execute_chat_tool(tool_name, string_args, user, scopes)
        end

        MCP::Tool::Response.new([MCP::Content::Text.new(result.to_s)])
      end.tap do |klass|
        klass.define_singleton_method(:execute_chat_tool) do |name, args, user, scopes = []|
          can_write = scopes.include?("write")
          if Gl::ToolRunner::WRITE_TOOLS.include?(name) && !can_write
            next "Error: write scope required for #{name}. Token has scopes: #{scopes.join(', ')}"
          end

          runner = Gl::ToolRunner.new(user: user, allow_writes: can_write)
          runner.call(name, args)
        end

        klass.define_singleton_method(:execute_post_writer_tool) do |klass_ref, args, user, scopes|
          resolved_name = klass_ref.name

          # Scope check BEFORE any DB mutation (find_or_create_by! below writes)
          unless READ_ONLY_POST_WRITER_TOOLS.include?(resolved_name) || scopes.include?("write")
            next "Error: write scope required for #{resolved_name}. Token has scopes: #{scopes.join(', ')}"
          end

          post_id = args.delete("post_id")
          post = Post.find(post_id)

          # Auto-find-or-create MCP conversation for this (user, post) pair
          conversation = ChatConversation.find_or_create_by!(
            user: user,
            context_type: "Post",
            context_id: post.id
          ) do |convo|
            convo.metadata = { "source" => "mcp" }
          end

          tool = klass_ref.new(user: user, post: post, conversation: conversation)
          tool.call(args)
        end
      end
    end
  end
end
