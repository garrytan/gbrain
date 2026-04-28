module ChatTools
  class BaseTool
    def self.name
      raise NotImplementedError
    end

    def self.description
      raise NotImplementedError
    end

    def self.input_schema
      raise NotImplementedError
    end

    # Terminal tools end the tool-calling loop without an extra LLM round-trip.
    # Override in subclasses that produce a final result.
    def self.terminal? = false

    # Confirmation-required tools create a PendingToolAction instead of executing
    # immediately. The tool loop detects this flag and stores the action ID in
    # message metadata. A server-rendered card with Confirm/Reject buttons appears
    # in chat. The write only happens when the admin clicks Confirm.
    #
    # Override in subclasses that perform database writes needing human approval.
    def self.confirmation_required? = false

    def self.to_tool_definition
      {
        name: name,
        description: description,
        input_schema: input_schema
      }
    end

    def initialize(user:, conversation: nil, newsroom: nil)
      @user = user
      @conversation = conversation
      @newsroom = newsroom
      @district_lookup = DistrictLookup.for_user(user)
    end

    def call(input)
      raise NotImplementedError
    end

    private

    attr_reader :user, :conversation, :newsroom, :district_lookup
  end
end
