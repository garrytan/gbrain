# Base class for Post Writer execution tools — write-capable tools used by
# PostWriterAgentService (Opus) to make changes to post content.
#
# These tools are the "execute agent" side of the Plan → Approve → Execute pipeline.
# They CAN modify the post. They are NEVER exposed to the Sonnet chat agent.
#
# Separate namespace from PostWriterTools (read-only planning tools) to prevent
# accidental mutation during the planning phase.
#
module PostWriterExecutionTools
  class BaseTool
    def self.name = raise NotImplementedError
    def self.description = raise NotImplementedError
    def self.input_schema = raise NotImplementedError

    def self.to_tool_definition
      { name: name, description: description, input_schema: input_schema }
    end

    def initialize(post:)
      @post = post
    end

    def call(_input)
      raise NotImplementedError
    end

    private

    attr_reader :post
  end
end
