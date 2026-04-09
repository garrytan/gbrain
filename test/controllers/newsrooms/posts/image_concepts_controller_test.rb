require "test_helper"

class Newsrooms::Posts::ImageConceptsControllerTest < ActionDispatch::IntegrationTest
  setup do
    @admin = users(:admin_user)
    @newsroom = newsrooms(:garrys_list)
    sign_in_as(@admin)
    @post = Post.create!(title: "Image Concepts Test", status: "draft", visibility: "public",
      author: @admin, newsroom: @newsroom, display_date: Time.current,
      structured_content: { "body" => "Sample post body content." })
  end

  test "create enqueues GenerateConceptsJob and returns cache_key" do
    assert_enqueued_with(job: GenerateConceptsJob) do
      post newsrooms_post_image_concepts_path(@newsroom, @post), params: { section_text: "intro" }
    end
    assert_response :success
    assert JSON.parse(response.body)["cache_key"].present?
  end

  test "create returns error when post has no content" do
    @post.update!(structured_content: { "body" => "" })
    post newsrooms_post_image_concepts_path(@newsroom, @post)
    assert_response :unprocessable_entity
  end

  test "show returns pending when cache is empty" do
    get newsrooms_post_image_concept_path(@newsroom, @post, id: "missing-cache-key")
    assert_response :success
    assert_equal "pending", JSON.parse(response.body)["status"]
  end

  test "requires auth" do
    delete session_path
    post newsrooms_post_image_concepts_path(@newsroom, @post)
    assert_redirected_to new_session_path
  end

  private

  def sign_in_as(user)
    post session_path, params: { email_address: user.email_address, password: "password" }
  end
end
