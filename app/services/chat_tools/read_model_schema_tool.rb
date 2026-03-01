module ChatTools
  class ReadModelSchemaTool < BaseTool
    def self.name
      "read_model_schema"
    end

    def self.description
      "Explore the database schema by reading Rails model definitions. ADMIN ONLY. " \
        "Pass a model name (e.g. 'User', 'Post', 'Membership') to see columns, associations, " \
        "enums, and scopes. Pass 'list' to see all available model names."
    end

    def self.input_schema
      {
        type: "object",
        properties: {
          model: {
            type: "string",
            description: "Model name (e.g. 'User', 'Post') or 'list' to see all models"
          }
        },
        required: ["model"]
      }
    end

    def call(input)
      return "This tool is only available to admin users." unless user.admin?

      model_name = (input["model"] || input[:model]).to_s.strip
      return "Please provide a model name, or 'list' to see all models." if model_name.blank?

      if model_name.downcase == "list"
        list_models
      else
        describe_model(model_name)
      end
    rescue => e
      Rails.logger.error("[ADMIN_SCHEMA] user=#{user.id} error=#{e.class}: #{e.message}")
      Sentry.capture_exception(e, level: :warning, extra: { tool: "read_model_schema", user_id: user.id }) if defined?(Sentry)
      "Error reading schema: #{e.message}"
    end

    private

    def list_models
      model_files = Dir.glob(Rails.root.join("app/models/*.rb")).sort
      names = model_files.filter_map do |f|
        basename = File.basename(f, ".rb")
        next if basename == "application_record"
        basename.camelize
      end
      "**Available models (#{names.length}):**\n\n#{names.join(', ')}"
    end

    def describe_model(model_name)
      # Resolve the model class safely
      klass = model_name.safe_constantize
      klass ||= model_name.singularize.camelize.safe_constantize

      unless klass && klass < ApplicationRecord
        return "Error: '#{model_name}' is not a valid ActiveRecord model. Use 'list' to see available models."
      end

      output = String.new
      output << "# #{klass.name}\n\n"
      output << "**Table:** `#{klass.table_name}`\n\n"

      # Columns
      output << "## Columns\n\n"
      output << "| Column | Type | Null | Default |\n"
      output << "| --- | --- | --- | --- |\n"
      klass.columns.each do |col|
        output << "| #{col.name} | #{col.type} | #{col.null} | #{col.default || 'nil'} |\n"
      end

      # Associations
      assocs = klass.reflect_on_all_associations
      if assocs.any?
        output << "\n## Associations\n\n"
        output << "| Type | Name | Class |\n"
        output << "| --- | --- | --- |\n"
        assocs.each do |assoc|
          output << "| #{assoc.macro} | #{assoc.name} | #{assoc.class_name} |\n"
        end
      end

      # Model file source (enums, scopes, validations)
      file_content = read_model_file(klass)
      if file_content
        output << "\n## Source Highlights\n\n"
        output << extract_highlights(file_content)
      end

      output
    end

    def read_model_file(klass)
      # Try direct path first, then underscore variations
      paths = [
        Rails.root.join("app/models/#{klass.name.underscore}.rb"),
        Rails.root.join("app/models/#{klass.name.demodulize.underscore}.rb")
      ]

      path = paths.find { |p| File.exist?(p) }
      return nil unless path

      File.read(path)
    rescue Errno::ENOENT
      nil
    end

    def extract_highlights(source)
      highlights = String.new

      # Extract enum definitions
      enums = source.scan(/^\s*(enum\s+\w+.*$)/).flatten
      if enums.any?
        highlights << "**Enums:**\n```ruby\n#{enums.join("\n")}\n```\n\n"
      end

      # Extract scopes
      scopes = source.scan(/^\s*(scope\s+:\w+.*$)/).flatten
      if scopes.any?
        highlights << "**Scopes:**\n```ruby\n#{scopes.join("\n")}\n```\n\n"
      end

      # Extract validations
      validations = source.scan(/^\s*(validates?\s+.*$)/).flatten
      if validations.any?
        highlights << "**Validations:**\n```ruby\n#{validations.join("\n")}\n```\n\n"
      end

      highlights.presence || "_No enums, scopes, or validations found in source._"
    end
  end
end
