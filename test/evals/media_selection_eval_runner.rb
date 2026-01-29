# frozen_string_literal: true

require "yaml"
require "json"

# MediaSelectionEvalRunner tests the LLM image selection in ContentMediaProcessor
# Verifies that important images (charts, infographics, photos) are correctly identified
class MediaSelectionEvalRunner
  class EvalResult
    attr_reader :name, :passed, :failures, :selected_images, :clean_content_length, :duration

    def initialize(name:, passed:, failures: [], selected_images: [], clean_content_length: 0, duration: 0)
      @name = name
      @passed = passed
      @failures = failures
      @selected_images = selected_images
      @clean_content_length = clean_content_length
      @duration = duration
    end

    def to_h
      {
        name: name,
        passed: passed,
        failures: failures,
        selected_images: selected_images.map { |i| i[:url] },
        clean_content_length: clean_content_length,
        duration_ms: (duration * 1000).round
      }
    end

    def failure_message
      return "Passed" if passed

      failures.map { |f| "#{f[:type]}: #{f[:error]}" }.join("\n")
    end
  end

  class << self
    def load_all_cases(base_path = nil)
      base_path ||= Rails.root.join("test/evals/cases/media_selection")
      cases = []

      Dir.glob("#{base_path}/**/*.yml").each do |file|
        yaml = YAML.safe_load(File.read(file), permitted_classes: [Symbol])
        yaml["file_path"] = file
        yaml["category"] = "media_selection"
        cases << yaml
      end

      cases
    end
  end

  def initialize(test_case)
    @test_case = test_case
  end

  def run
    start_time = Time.current

    # Load fixture
    fixture = load_fixture(@test_case["fixture"])
    return fixture_error_result(fixture[:error]) if fixture[:error]

    # Create ephemeral content source from fixture
    source = create_ephemeral_source(fixture)

    # Run image extraction and LLM selection
    processor = ContentMediaProcessor.new(source, verbose: true)
    image_urls = processor.send(:extract_body_image_urls, source.raw_content)
    candidates = image_urls.reject { |img| processor.send(:skip_image_url?, img[:url]) }

    puts "\n[MediaSelectionEval] Found #{image_urls.length} images, #{candidates.length} candidates after filtering"

    # Call the LLM to select images
    selected_images = processor.send(:select_images_with_llm, candidates)

    puts "[MediaSelectionEval] LLM selected #{selected_images.length} images"
    selected_images.each do |img|
      puts "  - #{img[:url].split('/').last}: #{img[:reason]}"
    end

    # Get clean content length
    source.reload
    clean_content_length = source.clean_content&.length || 0

    # Evaluate expectations
    failures = evaluate_expectations(selected_images, clean_content_length, fixture)

    duration = Time.current - start_time

    # Clean up
    source.destroy if source.persisted?

    EvalResult.new(
      name: @test_case["name"],
      passed: failures.empty?,
      failures: failures,
      selected_images: selected_images,
      clean_content_length: clean_content_length,
      duration: duration
    )
  end

  private

  def load_fixture(filename)
    path = Rails.root.join("test/evals/fixtures", filename)
    unless File.exist?(path)
      return { error: "Fixture not found: #{path}" }
    end

    JSON.parse(File.read(path), symbolize_names: true)
  rescue JSON::ParserError => e
    { error: "Invalid fixture JSON: #{e.message}" }
  end

  def fixture_error_result(error)
    EvalResult.new(
      name: @test_case["name"],
      passed: false,
      failures: [{ type: :fixture_error, error: error }],
      selected_images: [],
      clean_content_length: 0,
      duration: 0
    )
  end

  def create_ephemeral_source(fixture)
    cs = fixture[:content_source]
    ContentSource.create!(
      source_url: cs[:source_url],
      source_type: cs[:source_type] || :blog_post,
      title: cs[:title],
      raw_content: cs[:raw_content],
      metadata: cs[:metadata]
    )
  end

  def evaluate_expectations(selected_images, clean_content_length, fixture)
    failures = []

    @test_case["expectations"]&.each do |expectation|
      case expectation["type"]
      when "selects_expected_images"
        failure = evaluate_selects_expected_images(expectation, selected_images, fixture)
        failures << failure if failure
      when "extracts_clean_content"
        failure = evaluate_extracts_clean_content(expectation, clean_content_length)
        failures << failure if failure
      end
    end

    failures
  end

  def evaluate_selects_expected_images(expectation, selected_images, fixture)
    expected_filenames = expectation["expected_filenames"] || fixture[:expected_inline_images] || []
    min_selected = expectation["min_selected"] || expected_filenames.length

    # Check which expected images were selected
    selected_urls = selected_images.map { |i| i[:url] }
    found_count = expected_filenames.count do |filename|
      selected_urls.any? { |url| url.include?(filename) }
    end

    if found_count < min_selected
      missing = expected_filenames.reject { |f| selected_urls.any? { |url| url.include?(f) } }
      return {
        type: :selects_expected_images,
        error: "Only #{found_count}/#{min_selected} expected images selected. Missing: #{missing.join(', ')}"
      }
    end

    nil
  end

  def evaluate_extracts_clean_content(expectation, clean_content_length)
    min_length = expectation["min_length"] || 1000

    if clean_content_length < min_length
      return {
        type: :extracts_clean_content,
        error: "Clean content too short: #{clean_content_length} chars (expected >= #{min_length})"
      }
    end

    nil
  end
end
