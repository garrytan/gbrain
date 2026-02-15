require "test_helper"

class FeedsControllerTest < ActionDispatch::IntegrationTest
  setup do
    @user = users(:verified_user)
  end

  test "load_more requires authentication" do
    post load_more_feed_path, as: :turbo_stream
    assert_response :redirect
  end

  test "load_more returns turbo stream" do
    sign_in_as @user
    post load_more_feed_path, params: { offset: 0 }, as: :turbo_stream
    assert_response :success
  end

  test "load_more with offset" do
    sign_in_as @user
    post load_more_feed_path, params: { offset: 10 }, as: :turbo_stream
    assert_response :success
  end
end
