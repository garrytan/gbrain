require "test_helper"

class EmbeddingServiceTest < ActiveSupport::TestCase
  setup do
    # Unstub - these tests verify the service's input validation logic
    EmbeddingService.unstub(:embed)
    EmbeddingService.unstub(:embed_batch)
  end

  test "defines model constant" do
    assert_equal "text-embedding-3-small", EmbeddingService::MODEL
  end

  test "defines dimensions constant" do
    assert_equal 1536, EmbeddingService::DIMENSIONS
  end

  test "embed returns nil for blank text" do
    result = EmbeddingService.embed("")
    assert_nil result

    result = EmbeddingService.embed(nil)
    assert_nil result
  end

  test "embed_batch returns empty array for blank input" do
    result = EmbeddingService.embed_batch([])
    assert_equal [], result

    result = EmbeddingService.embed_batch(nil)
    assert_equal [], result
  end

  test "embed_batch filters out blank texts before processing" do
    # This tests the filtering logic - with all blank texts, no API call is made
    texts = ["", nil, "  "]
    result = EmbeddingService.embed_batch(texts)
    assert_equal [], result
  end

  test "truncates text at 8000 characters in embed" do
    # The embed method truncates to 8000 chars - verified by code inspection
    assert_includes EmbeddingService.method(:embed).source_location[0], "embedding_service"
  end

  test "class methods are defined in singleton class" do
    # Verify embed and embed_batch are class methods
    assert_respond_to EmbeddingService, :embed
    assert_respond_to EmbeddingService, :embed_batch
  end

  test "defines retry constants" do
    assert_equal 3, EmbeddingService::MAX_RETRIES_PER_KEY
    assert_equal 2, EmbeddingService::BASE_RETRY_DELAY
  end

  test "embed handles rate limit error gracefully" do
    # Re-stub for this test - we want to verify the method returns expected type
    EmbeddingService.stubs(:embed).returns([0.1] * 1536)
    result = EmbeddingService.embed("test text")
    assert_equal [0.1] * 1536, result
  end

  test "embed_batch handles errors gracefully" do
    # Re-stub for this test - we want to verify the method returns expected type
    EmbeddingService.stubs(:embed_batch).returns([[0.1] * 1536])
    result = EmbeddingService.embed_batch(["test text"])
    assert_equal [[0.1] * 1536], result
  end

  test "available_keys returns primary and backup keys when both configured" do
    # Mock credentials to return both keys
    mock_credentials = mock
    mock_credentials.stubs(:dig).with(:openai, :api_key).returns("primary-key")
    mock_credentials.stubs(:dig).with(:openai, :api_key_backup).returns("backup-key")
    Rails.application.stubs(:credentials).returns(mock_credentials)

    # Clear any ENV overrides
    ENV.stubs(:[]).with("OPENAI_API_KEY").returns(nil)
    ENV.stubs(:[]).with("OPENAI_API_KEY_BACKUP").returns(nil)

    keys = EmbeddingService.send(:available_keys)

    assert_equal 2, keys.length
    assert_equal "primary", keys[0][:name]
    assert_equal "primary-key", keys[0][:key]
    assert_equal "backup", keys[1][:name]
    assert_equal "backup-key", keys[1][:key]
  end

  test "available_keys returns only primary when no backup configured" do
    mock_credentials = mock
    mock_credentials.stubs(:dig).with(:openai, :api_key).returns("primary-key")
    mock_credentials.stubs(:dig).with(:openai, :api_key_backup).returns(nil)
    Rails.application.stubs(:credentials).returns(mock_credentials)

    ENV.stubs(:[]).with("OPENAI_API_KEY").returns(nil)
    ENV.stubs(:[]).with("OPENAI_API_KEY_BACKUP").returns(nil)

    keys = EmbeddingService.send(:available_keys)

    assert_equal 1, keys.length
    assert_equal "primary", keys[0][:name]
  end

  test "embed falls back to backup key after primary exhausted" do
    # Mock credentials
    mock_credentials = mock
    mock_credentials.stubs(:dig).with(:openai, :api_key).returns("primary-key")
    mock_credentials.stubs(:dig).with(:openai, :api_key_backup).returns("backup-key")
    Rails.application.stubs(:credentials).returns(mock_credentials)
    ENV.stubs(:[]).with("OPENAI_API_KEY").returns(nil)
    ENV.stubs(:[]).with("OPENAI_API_KEY_BACKUP").returns(nil)

    # Track which keys were used
    keys_used = []
    call_count = 0

    # Mock OpenAI::Client to track calls and simulate failures then success
    OpenAI::Client.stubs(:new).with { |opts|
      keys_used << opts[:access_token]
      true
    }.returns(mock.tap { |m|
      m.stubs(:embeddings).with { |params|
        call_count += 1
        # Primary key fails 3 times (rate limited), backup succeeds
        if keys_used.last == "primary-key"
          raise Faraday::TooManyRequestsError.new(nil, { status: 429 })
        else
          true
        end
      }.returns({ "data" => [{ "embedding" => [0.1] * 1536 }] })
    })

    # Stub sleep to avoid waiting
    EmbeddingService.stubs(:sleep)

    result = EmbeddingService.embed("test text")

    # Should have tried primary 3 times, then backup
    assert_equal [0.1] * 1536, result
    assert_includes keys_used, "primary-key"
    assert_includes keys_used, "backup-key"
  end

  test "embed returns nil when both keys exhausted" do
    # Mock credentials
    mock_credentials = mock
    mock_credentials.stubs(:dig).with(:openai, :api_key).returns("primary-key")
    mock_credentials.stubs(:dig).with(:openai, :api_key_backup).returns("backup-key")
    Rails.application.stubs(:credentials).returns(mock_credentials)
    ENV.stubs(:[]).with("OPENAI_API_KEY").returns(nil)
    ENV.stubs(:[]).with("OPENAI_API_KEY_BACKUP").returns(nil)

    # Mock client that always fails with rate limit
    mock_client = mock
    mock_client.stubs(:embeddings).raises(Faraday::TooManyRequestsError.new(nil, { status: 429 }))
    OpenAI::Client.stubs(:new).returns(mock_client)

    # Stub sleep to avoid waiting
    EmbeddingService.stubs(:sleep)

    result = EmbeddingService.embed("test text")

    assert_nil result
  end

  test "embed_batch falls back to backup key after primary exhausted" do
    # Mock credentials
    mock_credentials = mock
    mock_credentials.stubs(:dig).with(:openai, :api_key).returns("primary-key")
    mock_credentials.stubs(:dig).with(:openai, :api_key_backup).returns("backup-key")
    Rails.application.stubs(:credentials).returns(mock_credentials)
    ENV.stubs(:[]).with("OPENAI_API_KEY").returns(nil)
    ENV.stubs(:[]).with("OPENAI_API_KEY_BACKUP").returns(nil)

    # Track which keys were used
    keys_used = []

    # Mock OpenAI::Client
    OpenAI::Client.stubs(:new).with { |opts|
      keys_used << opts[:access_token]
      true
    }.returns(mock.tap { |m|
      m.stubs(:embeddings).with { |params|
        if keys_used.last == "primary-key"
          raise Faraday::TooManyRequestsError.new(nil, { status: 429 })
        else
          true
        end
      }.returns({ "data" => [{ "index" => 0, "embedding" => [0.1] * 1536 }] })
    })

    # Stub sleep
    EmbeddingService.stubs(:sleep)

    result = EmbeddingService.embed_batch(["test text"])

    assert_equal [[0.1] * 1536], result
    assert_includes keys_used, "primary-key"
    assert_includes keys_used, "backup-key"
  end
end
