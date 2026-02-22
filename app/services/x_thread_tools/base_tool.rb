module XThreadTools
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

    def self.to_tool_definition
      {
        name: name,
        description: description,
        input_schema: input_schema
      }
    end

    def initialize(user:)
      @user = user
    end

    def call(input)
      raise NotImplementedError
    end

    private

    attr_reader :user
  end
end
