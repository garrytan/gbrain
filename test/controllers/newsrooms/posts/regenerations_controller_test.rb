require "test_helper"

class Newsrooms::Posts::RegenerationsControllerTest < ActionDispatch::IntegrationTest
  setup do
    @admin = users(:admin_user)
    @newsroom = newsrooms(:garrys_list)
    sign_in_as(@admin)
    @post = create_post_with_bundle("Regen Test")
  end

  test "create enqueues PostRegenerationJob and updates status" do
    assert_enqueued_with(job: PostRegenerationJob) do
      post newsrooms_post_regenerations_path(@newsroom, @post), params: { tier: "quick" }
    end
    assert_equal "generating", @post.reload.generation_status
  end

  test "create rejects manual posts that cannot regenerate" do
    @post.update!(content_bundle: nil)
    post newsrooms_post_regenerations_path(@newsroom, @post), as: :json
    assert_response :unprocessable_entity
  end

  test "show returns generation status as JSON" do
    get newsrooms_post_regeneration_path(@newsroom, @post, id: "current")
    assert_response :success
    json = JSON.parse(response.body)
    assert json.key?("status")
    assert json.key?("updated_at")
  end

  test "requires auth" do
    delete session_path
    post newsrooms_post_regenerations_path(@newsroom, @post)
    assert_redirected_to new_session_path
  end

  private

  def sign_in_as(user)
    post session_path, params: { email_address: user.email_address, password: "password" }
  end

  def create_post_with_bundle(title)
    source = ContentSource.create!(
      source_type: :article,
      source_url: "https://example.com/#{SecureRandom.hex(4)}",
      title: "Test Source",
      crawl_status: :crawl_complete
    )
    bundle = ContentBundle.create!(
      root_content_source: source,
      bundle_type: :single,
      completeness_status: :bundle_complete
    )
    bundle.content_bundle_items.create!(content_source: source, role: :root, position: 0)
    Post.create!(title: title, status: "draft", visibility: "public",
      author: @admin, newsroom: @newsroom, display_date: Time.current,
      content_bundle: bundle)
  end
end
