module ChatTools
  class SetNameTool < BaseTool
    def self.name
      "set_user_name"
    end

    def self.description
      "Set the user's name when they share it. Use this immediately when a user tells you their name."
    end

    def self.input_schema
      {
        type: "object",
        properties: {
          first_name: {
            type: "string",
            description: "User's first name"
          },
          last_name: {
            type: ["string", "null"],
            description: "User's last name (optional)"
          }
        },
        required: ["first_name"]
      }
    end

    def call(input)
      input = input.with_indifferent_access
      first_name = input[:first_name]&.strip
      last_name = input[:last_name]&.strip

      return "No name provided" if first_name.blank?

      # Build full name
      full_name = [first_name, last_name].compact.join(" ")

      @user.update!(name: full_name)

      "Got it, #{first_name}! I've saved your name."
    rescue StandardError => e
      Rails.logger.error("SetNameTool error: #{e.message}")
      "Error saving name: #{e.message}"
    end
  end
end
