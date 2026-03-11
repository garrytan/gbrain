require "test_helper"

class Admin::PublicationsControllerTest < ActionDispatch::IntegrationTest
  setup do
    @admin = users(:admin_user)
    @pub = publications(:growsf_pub)
    sign_in_as @admin
  end

  test "index renders successfully" do
    get admin_publications_path
    assert_response :success
  end

  test "index requires admin" do
    sign_out
    sign_in_as users(:regular_user)
    get admin_publications_path
    assert_redirected_to root_path
  end

  test "show renders successfully" do
    get admin_publication_path(@pub)
    assert_response :success
  end

  test "new renders form" do
    get new_admin_publication_path
    assert_response :success
  end

  test "create with valid params" do
    assert_difference "Publication.count", 1 do
      post admin_publications_path, params: {
        publication: {
          name: "Test Pub",
          root_url: "https://testpub.example.com",
          source_type: "article",
          active: true
        }
      }
    end
    assert_redirected_to admin_publication_path(Publication.last)
  end

  test "create with invalid params renders form" do
    assert_no_difference "Publication.count" do
      post admin_publications_path, params: {
        publication: { name: "", root_url: "" }
      }
    end
    assert_response :unprocessable_entity
  end

  test "edit renders form" do
    get edit_admin_publication_path(@pub)
    assert_response :success
  end

  test "update with valid params" do
    patch admin_publication_path(@pub), params: {
      publication: { name: "Updated Pub" }
    }
    assert_redirected_to admin_publication_path(@pub)
    assert_equal "Updated Pub", @pub.reload.name
  end

  test "destroy removes publication" do
    pub = publications(:inactive_pub)
    assert_difference "Publication.count", -1 do
      delete admin_publication_path(pub)
    end
    assert_redirected_to admin_publications_path
  end

  test "analyze queues background job" do
    assert_enqueued_with(job: PublicationAnalyzeJob, args: [@pub.id]) do
      post analyze_admin_publication_path(@pub)
    end
    assert_redirected_to admin_publication_path(@pub)
  end
end
