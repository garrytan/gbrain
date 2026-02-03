require "test_helper"

class EmailSubscribersControllerTest < ActionDispatch::IntegrationTest
  test "creates subscriber with valid email" do
    assert_difference "EmailSubscriber.count", 1 do
      post subscribe_path, params: { email: "newuser@example.com" }
    end

    assert_redirected_to root_path
    assert_equal "Thanks for subscribing!", flash[:notice]
  end

  test "creates subscriber with source_url" do
    assert_difference "EmailSubscriber.count", 1 do
      post subscribe_path, params: {
        email: "newuser@example.com",
        source_url: "https://garryslist.org/posts/test-post"
      }
    end

    subscriber = EmailSubscriber.last
    assert_equal "https://garryslist.org/posts/test-post", subscriber.source_url
  end

  test "extracts UTM params from source_url" do
    post subscribe_path, params: {
      email: "newuser@example.com",
      source_url: "https://garryslist.org/posts/test?utm_source=twitter&utm_campaign=launch"
    }

    subscriber = EmailSubscriber.last
    assert_equal "twitter", subscriber.utm_params["utm_source"]
    assert_equal "launch", subscriber.utm_params["utm_campaign"]
  end

  test "rejects invalid email" do
    assert_no_difference "EmailSubscriber.count" do
      post subscribe_path, params: { email: "not-valid" }
    end

    assert_redirected_to root_path
    assert_match /doesn't look like a valid email/, flash[:alert]
  end

  test "rejects duplicate email" do
    EmailSubscriber.create!(email: "existing@example.com")

    assert_no_difference "EmailSubscriber.count" do
      post subscribe_path, params: { email: "existing@example.com" }
    end

    assert_redirected_to root_path
    assert_match /already subscribed/, flash[:alert]
  end

  test "handles blank email" do
    assert_no_difference "EmailSubscriber.count" do
      post subscribe_path, params: { email: "" }
    end

    assert_redirected_to root_path
  end

  test "returns turbo_stream on success" do
    post subscribe_path, params: { email: "turbo@example.com" }, as: :turbo_stream

    assert_response :success
    assert_equal "text/vnd.turbo-stream.html", response.media_type
  end

  test "returns turbo_stream on error" do
    EmailSubscriber.create!(email: "existing@example.com")

    post subscribe_path, params: { email: "existing@example.com" }, as: :turbo_stream

    assert_response :unprocessable_entity
    assert_equal "text/vnd.turbo-stream.html", response.media_type
  end
end
