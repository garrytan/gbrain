# frozen_string_literal: true

# Builds MCP::Server instances for Garry's List.
#
# Tool and prompt definitions are cached (they're stateless Class objects).
# A new MCP::Server is created per request with per-user server_context,
# eliminating the race condition where concurrent Puma threads could
# overwrite each other's user identity on a shared singleton.
#
# ─── Usage ────────────────────────────────────────────────────
#
#   server = Gl::McpServerFactory.build_for_request(
#     user: current_user,
#     scopes: ["read", "write"]
#   )
#   transport = MCP::Server::Transports::StreamableHTTPTransport.new(server, stateless: true)
#

module Gl
  class McpServerFactory
    INSTRUCTIONS = "Garry's List civic engagement platform admin tools. " \
      "Use find_post to search for posts, then view_draft/view_outline/view_research " \
      "to read them. Use create_edit_plan to plan and execute edits. " \
      "Use search_knowledge and search_web for research."

    # Cached tool definitions — stateless Class objects, safe to share across requests.
    def self.cached_tools
      @cached_tools ||= McpToolAdapter.build_tools
    end

    # Cached prompt definitions — stateless, safe to share.
    def self.cached_prompts
      @cached_prompts ||= McpPromptDefinitions.all
    end

    # Build a per-request server with user-specific context.
    # MCP::Server.new just maps tools to a hash — lightweight.
    def self.build_for_request(user:, scopes: [])
      MCP::Server.new(
        name: "garryslist",
        title: "Garry's List Admin Tools",
        version: Rails.application.config.respond_to?(:version) ? Rails.application.config.version : "1.0.0",
        instructions: INSTRUCTIONS,
        tools: cached_tools,
        prompts: cached_prompts,
        server_context: { user: user, scopes: scopes }
      )
    end

    # Reset cached tools/prompts (for testing)
    def self.reset!
      @cached_tools = nil
      @cached_prompts = nil
    end
  end
end
