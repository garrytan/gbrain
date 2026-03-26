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

    def self.to_tool_definition
      {
        name: name,
        description: description,
        input_schema: input_schema
      }
    end

    def initialize(user:)
      @user = user
      @district_lookup = DistrictLookup.for_user(user)
    end

    def call(input)
      raise NotImplementedError
    end

    private

    attr_reader :user, :district_lookup
  end
end
