require "test_helper"
require "yaml"

class SchemaAnnotationTest < ActiveSupport::TestCase
  DOMAINS_CONFIG = Rails.root.join("config/schema_domains.yml")
  SKIP_COLUMNS = %w[id created_at updated_at].freeze

  setup do
    @domains = YAML.load_file(DOMAINS_CONFIG).reject { |k, _| k.start_with?("#") || !k.is_a?(String) }
    @all_domain_models = @domains.values.flatten.compact
  end

  # -- MODEL COVERAGE (hard fail) --

  test "every AR model file has Data Documentation annotation" do
    missing = []

    ar_model_files.each do |file|
      content = File.read(file)
      model_name = File.basename(file, ".rb").camelize

      # Skip non-AR classes
      klass = model_name.safe_constantize
      next unless klass && klass < ApplicationRecord

      unless content.include?("== Data Documentation ==")
        missing << model_name
      end
    end

    assert missing.empty?,
      "Models missing == Data Documentation == annotation:\n  #{missing.join("\n  ")}"
  end

  test "every AR model is listed in schema_domains.yml" do
    missing = []

    ar_model_files.each do |file|
      model_name = File.basename(file, ".rb").camelize
      klass = model_name.safe_constantize
      next unless klass && klass < ApplicationRecord

      unless @all_domain_models.include?(model_name)
        missing << model_name
      end
    end

    assert missing.empty?,
      "AR models not in config/schema_domains.yml:\n  #{missing.join("\n  ")}"
  end

  # -- TIER 1: HARD FAIL (non-obvious columns) --

  test "JSONB columns must have annotation" do
    missing = []

    each_annotated_model do |klass, annotation|
      klass.columns.each do |col|
        next unless col.type == :jsonb
        next if SKIP_COLUMNS.include?(col.name)

        unless annotation&.key_columns&.key?(col.name)
          missing << "#{klass.name}.#{col.name}"
        end
      end
    end

    assert missing.empty?,
      "JSONB columns missing annotation:\n  #{missing.join("\n  ")}"
  end

  test "status columns must have annotation" do
    missing = []

    each_annotated_model do |klass, annotation|
      klass.columns.each do |col|
        next unless col.name == "status" || col.name.end_with?("_status", "_state")
        next if SKIP_COLUMNS.include?(col.name)

        unless annotation&.key_columns&.key?(col.name)
          missing << "#{klass.name}.#{col.name}"
        end
      end
    end

    assert missing.empty?,
      "Status/state columns missing annotation:\n  #{missing.join("\n  ")}"
  end

  test "models with STATUSES constant must have Status Lifecycle section" do
    missing = []

    each_annotated_model do |klass, annotation|
      has_statuses = klass.const_defined?(:STATUSES, false) rescue false
      has_enum_status = klass.respond_to?(:defined_enums) && klass.defined_enums.key?("status")

      if (has_statuses || has_enum_status) && annotation&.status_lifecycles&.empty?
        missing << klass.name
      end
    end

    assert missing.empty?,
      "Models with STATUSES constant but no == Status Lifecycle == section:\n  #{missing.join("\n  ")}"
  end

  private

  # Non-AR files to skip: base classes, CurrentAttributes, plain Ruby, aliases
  SKIP_FILES = %w[application_record analytics_record current admin_session digest_email digest_reply].freeze

  def ar_model_files
    Dir.glob(Rails.root.join("app/models/*.rb")).reject do |f|
      SKIP_FILES.include?(File.basename(f, ".rb"))
    end
  end

  def each_annotated_model
    @all_domain_models.each do |model_name|
      klass = model_name.safe_constantize
      next unless klass && klass < ApplicationRecord

      file = Rails.root.join("app/models/#{model_name.underscore}.rb")
      file = Rails.root.join("app/models/#{model_name.demodulize.underscore}.rb") unless File.exist?(file)
      next unless File.exist?(file)

      annotation = ModelAnnotationParser.parse(file)
      yield klass, annotation
    end
  end
end
