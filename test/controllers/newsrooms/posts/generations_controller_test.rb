require "test_helper"

class Newsrooms::Posts::GenerationsControllerTest < ActionDispatch::IntegrationTest
  setup do
    @admin = users(:admin_user)
    @newsroom = newsrooms(:garrys_list)
    sign_in_as(@admin)
  end

  # ─── New ─────────────────────────────────────────────────

  test "new renders generation form" do
    get new_newsrooms_posts_generation_path(@newsroom)
    assert_response :success
    assert_select "form"
    assert_select "textarea[name='prompt']"
    assert_select "select[name='writing_voice_id']"
    assert_select "select[name='writing_context_id']"
  end

  test "new loads writing voices and contexts" do
    # Uses fixtures: admin_active_voice (active) and policy_argument (context)
    get new_newsrooms_posts_generation_path(@newsroom)
    assert_response :success
    # Verify active voices are loaded (admin_active_voice fixture)
    assert_match "Garry&#39;s Voice", response.body
    # Verify contexts are loaded (policy_argument fixture)
    assert_match "Policy Argument", response.body
  end

  test "new requires authentication" do
    delete session_path
    get new_newsrooms_posts_generation_path(@newsroom)
    assert_redirected_to new_session_path
  end

  # ─── Create ──────────────────────────────────────────────

  test "create generates post from prompt" do
    assert_difference "Post.count", 1 do
      post newsrooms_posts_generation_path(@newsroom), params: {
        prompt: "Write about housing policy in San Francisco",
        tier: "quick"
      }
    end

    post_record = Post.last
    assert_redirected_to edit_newsrooms_post_path(@newsroom, post_record)
    assert_equal "generating", post_record.generation_status
    assert_equal @newsroom, post_record.newsroom
    assert_equal @admin, post_record.author
  end

  test "create with lfg tier uses max thinking mode" do
    assert_difference "Post.count", 1 do
      post newsrooms_posts_generation_path(@newsroom), params: {
        prompt: "Write about tech policy",
        tier: "lfg"
      }
    end

    post_record = Post.last
    assert_redirected_to edit_newsrooms_post_path(@newsroom, post_record)
    assert_equal "lfg", post_record.generation_tier
  end

  test "create with outline_only option" do
    post newsrooms_posts_generation_path(@newsroom), params: {
      prompt: "Write about election reform",
      outline_only: "1"
    }

    assert_redirected_to edit_newsrooms_post_path(@newsroom, Post.last)
  end

  test "create with skip_discovery option" do
    post newsrooms_posts_generation_path(@newsroom), params: {
      prompt: "Write about this specific article https://example.com/article",
      skip_discovery: "1"
    }

    assert_redirected_to edit_newsrooms_post_path(@newsroom, Post.last)
  end

  test "create with writing_voice_id" do
    # Use fixture instead of inline creation (validation requires voice_dna keys)
    voice = writing_voices(:admin_active_voice)

    post newsrooms_posts_generation_path(@newsroom), params: {
      prompt: "Write about tech",
      writing_voice_id: voice.id
    }

    assert_redirected_to edit_newsrooms_post_path(@newsroom, Post.last)
  end

  test "create with writing_context_id" do
    # Use fixture instead of inline creation (validation requires slug)
    context = writing_contexts(:policy_argument)

    post newsrooms_posts_generation_path(@newsroom), params: {
      prompt: "Write about breaking news",
      writing_context_id: context.id
    }

    assert_redirected_to edit_newsrooms_post_path(@newsroom, Post.last)
  end

  test "create requires authentication" do
    delete session_path
    post newsrooms_posts_generation_path(@newsroom), params: { prompt: "Test" }
    assert_redirected_to new_session_path
  end

  test "create returns JSON on error" do
    # Empty prompt should fail
    post newsrooms_posts_generation_path(@newsroom), params: { prompt: "" }, as: :json
    assert_response :unprocessable_entity
    json = JSON.parse(response.body)
    assert json["error"].present?
  end

  private

  def sign_in_as(user)
    post session_path, params: { email_address: user.email_address, password: "password" }
  end
end
