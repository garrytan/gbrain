require "test_helper"

class MediaTextExtractorTest < ActiveSupport::TestCase
  setup do
    @service = MediaTextExtractor.new(verbose: false)
  end

  # Concern inclusion tests
  test "includes BatchProcessor concern" do
    assert @service.respond_to?(:format_duration)
    assert @service.respond_to?(:log_batch_progress)
  end

  test "includes LlmResponseParser concern" do
    assert @service.respond_to?(:parse_llm_json)
  end

  test "includes GracefulShutdown concern" do
    assert @service.respond_to?(:should_stop?)
  end

  # Initialization tests
  test "initializes with stats tracking" do
    service = MediaTextExtractor.new(verbose: false)
    stats = service.instance_variable_get(:@stats)

    assert_equal 0, stats[:processed]
    assert_equal 0, stats[:skipped]
    assert_equal 0, stats[:failed]
    assert_equal 0, stats[:with_text]
  end

  test "initializes with LlmClient" do
    service = MediaTextExtractor.new(verbose: false)
    llm = service.instance_variable_get(:@llm)
    assert_not_nil llm
    assert_kind_of LlmClient, llm
  end

  # Worker ID tests
  test "kill_file_name without worker_id" do
    service = MediaTextExtractor.new(verbose: false)
    assert_equal "ocr", service.kill_file_name
  end

  test "kill_file_name with worker_id" do
    service = MediaTextExtractor.new(verbose: false, worker_id: 2, total_workers: 4)
    assert_equal "ocr.2", service.kill_file_name
  end

  # JSON response parsing tests (via LlmResponseParser)
  test "parses valid JSON response" do
    json = '{"visual_description": "A photo of a building", "extracted_text": "City Hall"}'
    result = @service.parse_llm_json(json)

    assert_equal "A photo of a building", result[:visual_description]
    assert_equal "City Hall", result[:extracted_text]
  end

  test "parses JSON with markdown wrapper" do
    json = "```json\n{\"visual_description\": \"Test\", \"extracted_text\": \"Hello\"}\n```"
    result = @service.parse_llm_json(json)

    assert_equal "Test", result[:visual_description]
    assert_equal "Hello", result[:extracted_text]
  end

  test "returns default for invalid JSON" do
    result = @service.parse_llm_json("not json", default: { error: true })
    assert_equal({ error: true }, result)
  end

  # Skip method tests
  test "skip increments skipped count" do
    media = ContentMedia.new(id: 1)
    @service.send(:skip, media, "test reason")

    stats = @service.instance_variable_get(:@stats)
    assert_equal 1, stats[:skipped]
  end
end
