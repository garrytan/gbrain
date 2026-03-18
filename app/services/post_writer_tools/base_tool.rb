# Base class for Post Writer tools — read-only planning tools used by the
# Sonnet chat agent to understand a post and create edit plans.
#
# These tools are the "plan agent" side of the Plan → Approve → Execute pipeline.
# They NEVER modify the post. The only mutation is create_edit_plan saving the
# plan JSON to conversation.working_draft.
#
# Including class must implement:
#   - self.name        → String (Anthropic tool name)
#   - self.description → String (tool description for the LLM)
#   - self.input_schema → Hash (JSON schema)
#   - call(input)      → String (tool result)
#
module PostWriterTools
  VALID_EDIT_TYPES = %w[revise_section revise_full enhance_outline source_audit revise_research generate_body].freeze

  class BaseTool
    def self.name = raise NotImplementedError
    def self.description = raise NotImplementedError
    def self.input_schema = raise NotImplementedError

    def self.to_tool_definition
      { name: name, description: description, input_schema: input_schema }
    end

    def initialize(user:, post:, conversation: nil)
      @user = user
      @post = post
      @conversation = conversation
    end

    def call(_input)
      raise NotImplementedError
    end

    private

    attr_reader :user, :post, :conversation
  end
end
