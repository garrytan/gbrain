module ChatTools
  class SetUserDistrictTool < BaseTool
    def self.name
      "set_user_district"
    end

    def self.description
      "Save the user's SF Supervisor district (1-11) to their profile. Use this once you've determined their district from their address."
    end

    def self.input_schema
      {
        type: "object",
        properties: {
          district: {
            type: "integer",
            description: "The SF Supervisor district number (1-11)"
          }
        },
        required: ["district"]
      }
    end

    def call(input)
      district = input["district"] || input[:district]

      unless district.is_a?(Integer) && district >= 1 && district <= 11
        return "Invalid district number. Must be 1-11."
      end

      @user.update!(supervisor_district: district)

      "Successfully saved District #{district} to the user's profile. They're in Supervisor District #{district}."
    rescue => e
      "Error saving district: #{e.message}"
    end
  end
end
