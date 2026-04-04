# frozen_string_literal: true

# Fix MCP gem Content serialization: the gem's to_h uses .compact to strip
# nil annotations, but to_json/as_json uses default instance variable dump
# which includes "annotations": null. The MCP spec requires annotations to
# be either an object or omitted — null breaks Claude Code's Zod validation.

module McpContentSerializationFix
  def as_json(*)
    to_h
  end
end

Rails.application.config.after_initialize do
  [MCP::Content::Text, MCP::Content::Image, MCP::Content::Audio, MCP::Content::EmbeddedResource].each do |klass|
    klass.prepend(McpContentSerializationFix)
  end
end
