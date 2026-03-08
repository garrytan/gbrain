# frozen_string_literal: true

require "test_helper"

class Admin::Odo::ContextsControllerTest < ActionDispatch::IntegrationTest
  setup do
    @admin = users(:admin_user)
    @garry = users(:garry_tan)
    @context = writing_contexts(:policy_argument)
    sign_in_as(@admin)
  end

  test "index shows contexts for user" do
    get admin_odo_user_contexts_path(@garry)
    assert_response :success
  end

  test "show displays context detail" do
    get admin_odo_user_context_path(@garry, @context)
    assert_response :success
    assert_match @context.name, response.body
  end

  test "new renders form" do
    get new_admin_odo_user_context_path(@garry)
    assert_response :success
  end

  test "create saves new context" do
    assert_difference "WritingContext.count", 1 do
      post admin_odo_user_contexts_path(@garry), params: {
        writing_context: { name: "Test Context", slug: "test_ctx_new", description: "Test" }
      }
    end
    ctx = WritingContext.last
    assert_redirected_to admin_odo_user_context_path(@garry, ctx)
    assert_equal @garry, ctx.user
  end

  test "update saves changes" do
    personal = writing_contexts(:personal_context)
    patch admin_odo_user_context_path(@admin, personal), params: {
      writing_context: { description: "Updated desc" }
    }
    assert_redirected_to admin_odo_user_context_path(@admin, personal)
    assert_equal "Updated desc", personal.reload.description
  end

  test "update on global context redirects with alert" do
    patch admin_odo_user_context_path(@garry, @context), params: {
      writing_context: { description: "Hacked" }
    }
    assert_redirected_to admin_odo_user_contexts_path(@garry)
    assert_equal "Policy Argument", @context.reload.name
    assert_match "Global contexts cannot be edited here", flash[:alert]
  end

  test "destroy personal context works" do
    personal = writing_contexts(:personal_context)
    assert_difference "WritingContext.count", -1 do
      delete admin_odo_user_context_path(@admin, personal)
    end
    assert_redirected_to admin_odo_user_contexts_path(@admin)
  end

  test "destroy global context redirects with alert" do
    assert_no_difference "WritingContext.count" do
      delete admin_odo_user_context_path(@garry, @context)
    end
    assert_redirected_to admin_odo_user_contexts_path(@garry)
    assert_match "Global contexts cannot be deleted here", flash[:alert]
  end

  test "clone_context creates personal copy" do
    assert_difference "WritingContext.count", 1 do
      post clone_context_admin_odo_user_context_path(@garry, @context)
    end
    clone = WritingContext.last
    assert_equal @garry, clone.user
    assert_equal @context, clone.cloned_from
    assert_not clone.is_global?
  end
end
