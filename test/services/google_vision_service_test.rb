require "test_helper"

class GoogleVisionServiceTest < ActiveSupport::TestCase
  setup do
    # Unstub for service-level testing
    GoogleVisionService.any_instance.unstub(:detect_text)

    @service = GoogleVisionService.new
    @service.stubs(:api_key).returns("test-api-key")
  end

  test "raises ApiKeyMissingError without API key" do
    @service.stubs(:api_key).returns(nil)

    assert_raises(GoogleVisionService::ApiKeyMissingError) do
      @service.detect_text(image_data: "base64data", image_width: 100, image_height: 100)
    end
  end

  test "parses DOCUMENT_TEXT_DETECTION response into words and lanes" do
    api_response = {
      "responses" => [{
        "fullTextAnnotation" => {
          "text" => "Hello world",
          "pages" => [{
            "blocks" => [{
              "paragraphs" => [{
                "words" => [
                  {
                    "symbols" => [
                      { "text" => "H", "boundingBox" => { "vertices" => [{ "x" => 10, "y" => 10 }, { "x" => 20, "y" => 10 }, { "x" => 20, "y" => 30 }, { "x" => 10, "y" => 30 }] } },
                      { "text" => "e", "boundingBox" => { "vertices" => [{ "x" => 20, "y" => 10 }, { "x" => 30, "y" => 10 }, { "x" => 30, "y" => 30 }, { "x" => 20, "y" => 30 }] } },
                      { "text" => "l", "boundingBox" => { "vertices" => [{ "x" => 30, "y" => 10 }, { "x" => 40, "y" => 10 }, { "x" => 40, "y" => 30 }, { "x" => 30, "y" => 30 }] } },
                      { "text" => "l", "boundingBox" => { "vertices" => [{ "x" => 40, "y" => 10 }, { "x" => 50, "y" => 10 }, { "x" => 50, "y" => 30 }, { "x" => 40, "y" => 30 }] } },
                      { "text" => "o", "boundingBox" => { "vertices" => [{ "x" => 50, "y" => 10 }, { "x" => 60, "y" => 10 }, { "x" => 60, "y" => 30 }, { "x" => 50, "y" => 30 }] } }
                    ],
                    "boundingBox" => { "vertices" => [{ "x" => 10, "y" => 10 }, { "x" => 60, "y" => 10 }, { "x" => 60, "y" => 30 }, { "x" => 10, "y" => 30 }] }
                  },
                  {
                    "symbols" => [
                      { "text" => "w", "boundingBox" => { "vertices" => [{ "x" => 70, "y" => 10 }, { "x" => 80, "y" => 10 }, { "x" => 80, "y" => 30 }, { "x" => 70, "y" => 30 }] } },
                      { "text" => "o", "boundingBox" => { "vertices" => [{ "x" => 80, "y" => 10 }, { "x" => 90, "y" => 10 }, { "x" => 90, "y" => 30 }, { "x" => 80, "y" => 30 }] } },
                      { "text" => "r", "boundingBox" => { "vertices" => [{ "x" => 90, "y" => 10 }, { "x" => 95, "y" => 10 }, { "x" => 95, "y" => 30 }, { "x" => 90, "y" => 30 }] } },
                      { "text" => "l", "boundingBox" => { "vertices" => [{ "x" => 95, "y" => 10 }, { "x" => 100, "y" => 10 }, { "x" => 100, "y" => 30 }, { "x" => 95, "y" => 30 }] } },
                      { "text" => "d", "boundingBox" => { "vertices" => [{ "x" => 100, "y" => 10 }, { "x" => 110, "y" => 10 }, { "x" => 110, "y" => 30 }, { "x" => 100, "y" => 30 }] } }
                    ],
                    "boundingBox" => { "vertices" => [{ "x" => 70, "y" => 10 }, { "x" => 110, "y" => 10 }, { "x" => 110, "y" => 30 }, { "x" => 70, "y" => 30 }] }
                  }
                ]
              }]
            }]
          }]
        }
      }]
    }

    @service.stubs(:call_api_with_retry).returns(api_response)

    result = @service.detect_text(image_data: "base64", image_width: 200, image_height: 100)

    assert_equal 2, result[:words].size
    assert_equal "Hello", result[:words][0][:text]
    assert_equal "world", result[:words][1][:text]
    assert_equal "Hello world", result[:full_text]

    # Check normalized coordinates (200px wide, 100px tall)
    assert_in_delta 0.05, result[:words][0][:bbox][:x], 0.001  # 10/200
    assert_in_delta 0.1, result[:words][0][:bbox][:y], 0.001   # 10/100
    assert_in_delta 0.25, result[:words][0][:bbox][:w], 0.001  # 50/200

    # Check character data
    assert_equal 5, result[:words][0][:chars].size
    assert_equal "H", result[:words][0][:chars][0][:text]

    # Check lane grouping (both words on same line)
    assert_equal 1, result[:lanes].size
    assert_equal [0, 1], result[:lanes][0][:word_indices]
  end

  test "returns empty result for no text" do
    api_response = { "responses" => [{ "fullTextAnnotation" => nil }] }
    @service.stubs(:call_api_with_retry).returns(api_response)

    result = @service.detect_text(image_data: "base64", image_width: 200, image_height: 100)

    assert_equal [], result[:words]
    assert_equal [], result[:lanes]
    assert_equal "", result[:full_text]
  end

  test "groups words into separate lanes by y-position" do
    api_response = {
      "responses" => [{
        "fullTextAnnotation" => {
          "text" => "Line1 Line2",
          "pages" => [{
            "blocks" => [{
              "paragraphs" => [{
                "words" => [
                  {
                    "symbols" => [{ "text" => "Line1", "boundingBox" => { "vertices" => [{ "x" => 10, "y" => 10 }, { "x" => 60, "y" => 10 }, { "x" => 60, "y" => 30 }, { "x" => 10, "y" => 30 }] } }],
                    "boundingBox" => { "vertices" => [{ "x" => 10, "y" => 10 }, { "x" => 60, "y" => 10 }, { "x" => 60, "y" => 30 }, { "x" => 10, "y" => 30 }] }
                  },
                  {
                    "symbols" => [{ "text" => "Line2", "boundingBox" => { "vertices" => [{ "x" => 10, "y" => 50 }, { "x" => 60, "y" => 50 }, { "x" => 60, "y" => 70 }, { "x" => 10, "y" => 70 }] } }],
                    "boundingBox" => { "vertices" => [{ "x" => 10, "y" => 50 }, { "x" => 60, "y" => 50 }, { "x" => 60, "y" => 70 }, { "x" => 10, "y" => 70 }] }
                  }
                ]
              }]
            }]
          }]
        }
      }]
    }

    @service.stubs(:call_api_with_retry).returns(api_response)

    result = @service.detect_text(image_data: "base64", image_width: 100, image_height: 100)

    assert_equal 2, result[:lanes].size
    assert_equal [0], result[:lanes][0][:word_indices]
    assert_equal [1], result[:lanes][1][:word_indices]
  end

  test "normalizes coordinates to 0.0-1.0 and clamps" do
    api_response = {
      "responses" => [{
        "fullTextAnnotation" => {
          "text" => "Test",
          "pages" => [{
            "blocks" => [{
              "paragraphs" => [{
                "words" => [{
                  "symbols" => [],
                  "boundingBox" => { "vertices" => [{ "x" => 0, "y" => 0 }, { "x" => 100, "y" => 0 }, { "x" => 100, "y" => 50 }, { "x" => 0, "y" => 50 }] }
                }]
              }]
            }]
          }]
        }
      }]
    }

    @service.stubs(:call_api_with_retry).returns(api_response)

    result = @service.detect_text(image_data: "base64", image_width: 100, image_height: 100)

    bbox = result[:words][0][:bbox]
    assert_in_delta 0.0, bbox[:x], 0.001
    assert_in_delta 0.0, bbox[:y], 0.001
    assert_in_delta 1.0, bbox[:w], 0.001
    assert_in_delta 0.5, bbox[:h], 0.001
  end
end
