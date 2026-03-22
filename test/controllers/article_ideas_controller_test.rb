require "test_helper"

class ArticleIdeasControllerTest < ActionDispatch::IntegrationTest
  # ─── Member creates article idea ─────────────────────────────

  test "member can access new article idea form" do
    sign_in_as users(:verified_user)

    get new_article_idea_path
    assert_response :success
  end

  test "member can create article idea" do
    user = users(:verified_user)
    sign_in_as user

    ArticleIdeaEnrichmentJob.stubs(:perform_later)

    assert_difference "ArticleIdea.count", 1 do
      post article_ideas_path, params: {
        article_idea: { body: "Write about the new housing bill in Sacramento" }
      }
    end

    idea = ArticleIdea.last
    assert_equal user, idea.user
    assert_equal "Write about the new housing bill in Sacramento", idea.body
    assert_equal "enriching", idea.status
    assert_redirected_to article_idea_path(idea)
    assert_equal "Your article idea has been submitted! We're finding relevant sources now.", flash[:notice]
  end

  test "create enqueues ArticleIdeaEnrichmentJob" do
    sign_in_as users(:verified_user)

    ArticleIdeaEnrichmentJob.expects(:perform_later).once

    post article_ideas_path, params: {
      article_idea: { body: "Write about BART extension" }
    }
  end

  test "create with blank body re-renders form" do
    sign_in_as users(:verified_user)

    ArticleIdeaEnrichmentJob.expects(:perform_later).never

    assert_no_difference "ArticleIdea.count" do
      post article_ideas_path, params: {
        article_idea: { body: "" }
      }
    end

    assert_response :unprocessable_entity
  end

  # ─── Member views their article idea ─────────────────────────

  test "member can view their own article idea" do
    user = users(:verified_user)
    sign_in_as user

    idea = article_ideas(:pending_idea)
    get article_idea_path(idea)
    assert_response :success
  end

  test "member cannot view another user's article idea" do
    sign_in_as users(:verified_user)

    # enriched_unread_idea belongs to admin_user, not verified_user
    idea = article_ideas(:enriched_unread_idea)
    get article_idea_path(idea)
    assert_response :not_found
  end

  # ─── Non-member rejected ─────────────────────────────────────

  test "unauthenticated user is redirected from new" do
    get new_article_idea_path
    assert_response :redirect
  end

  test "unauthenticated user is redirected from create" do
    assert_no_difference "ArticleIdea.count" do
      post article_ideas_path, params: {
        article_idea: { body: "Should not work" }
      }
    end
    assert_response :redirect
  end

  test "non-member user (applicant) is redirected from new" do
    sign_in_as users(:applicant_user)

    get new_article_idea_path
    assert_response :redirect
    assert_redirected_to membership_path
  end

  test "non-member user (applicant) is redirected from create" do
    sign_in_as users(:applicant_user)

    assert_no_difference "ArticleIdea.count" do
      post article_ideas_path, params: {
        article_idea: { body: "Should not work" }
      }
    end
    assert_response :redirect
    assert_redirected_to membership_path
  end

  test "user without membership is redirected" do
    sign_in_as users(:regular_user)

    get new_article_idea_path
    assert_response :redirect
    assert_redirected_to membership_path
  end

  # ─── Blocked user cannot access ─────────────────────────────

  test "blocked user is redirected from new article idea" do
    blocked = users(:blocked_user)
    sign_in_as blocked

    get new_article_idea_path
    assert_response :redirect
  end

  test "blocked user cannot create article idea" do
    blocked = users(:blocked_user)
    sign_in_as blocked

    assert_no_difference "ArticleIdea.count" do
      post article_ideas_path, params: {
        article_idea: { body: "Should be blocked" }
      }
    end
    assert_response :redirect
  end

  # ─── Admin can also create (admin passes require_member) ────

  test "admin can create article idea" do
    admin = users(:admin_user)
    sign_in_as admin

    ArticleIdeaEnrichmentJob.stubs(:perform_later)

    assert_difference "ArticleIdea.count", 1 do
      post article_ideas_path, params: {
        article_idea: { body: "Admin idea about local politics" }
      }
    end

    idea = ArticleIdea.last
    assert_equal admin, idea.user
  end
end
